import { pathSegment } from '../utils/path-segment.js';
import { DataManagementClient } from '@aps_sdk/data-management';
import type { AuthProvider } from '../auth/index.js';
import { ApsApiError } from '../http/errors.js';
import { addBPrefix } from '../utils/project-id.js';
import { logger } from '../logger.js';

// Validate before prefixing. The SDK encodes arguments itself. Encoded paths
// passed to callSdk are only for diagnostics and are evaluated before dispatch.
function sdkId(id: string): string {
  pathSegment(id);
  return addBPrefix(id);
}

const MAX_SDK_RETRIES = 3;
const INITIAL_BACKOFF_MS = 1_000;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Minimal adapter to make our AuthProvider compatible with APS SDK */
function toSdkAuth(auth: AuthProvider): { getAccessToken(): Promise<string> } {
  return { getAccessToken: (): Promise<string> => auth.getAccessToken() };
}

/**
 * Wrap APS SDK calls with error normalization and exponential-backoff retry.
 * Retries on 401 (token refresh), 429 (rate limit), and 5xx (transient server error).
 * Matches the behaviour of apsRequest() in http/client.ts.
 */
async function callSdk<T>(
  fn: () => Promise<T>,
  method: string,
  path: string,
  auth?: AuthProvider,
): Promise<T> {
  let backoffMs = INITIAL_BACKOFF_MS;

  for (let attempt = 0; attempt <= MAX_SDK_RETRIES; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof ApsApiError) throw err; // already wrapped — propagate immediately

      const e = err as Record<string, unknown>;
      const status = (e['status'] ?? e['statusCode'] ?? 500) as number;
      const message = err instanceof Error ? err.message : String(err);

      if (status === 401 && attempt < MAX_SDK_RETRIES) {
        logger.warn({ path, attempt }, 'DM SDK 401; invalidating token and retrying');
        auth?.invalidateToken?.();
        continue;
      }

      if (status === 429 && attempt < MAX_SDK_RETRIES) {
        const waitMs = backoffMs * (0.5 + Math.random() * 0.5);
        logger.warn({ path, attempt, waitMs }, 'DM SDK rate limited; backing off');
        await sleep(waitMs);
        backoffMs = Math.min(backoffMs * 2, 60_000);
        continue;
      }

      if (status >= 500 && attempt < MAX_SDK_RETRIES) {
        const waitMs = backoffMs * (0.5 + Math.random() * 0.5);
        logger.warn({ path, status, attempt, waitMs }, 'DM SDK 5xx; retrying');
        await sleep(waitMs);
        backoffMs = Math.min(backoffMs * 2, 30_000);
        continue;
      }

      throw new ApsApiError(status, method, path, message);
    }
  }

  throw new Error(`DM SDK call to ${path} failed after ${MAX_SDK_RETRIES} retries`);
}

export interface ApsHub {
  id: string;
  name: string;
  region: string;
  type: string;
}

export interface ApsProject {
  id: string;
  name: string;
  type: string;
  status?: string;
}

export interface ApsFolder {
  id: string;
  name: string;
  type: 'folders' | 'items';
  objectCount?: number;
}

export interface ApsItem {
  id: string;
  name: string;
  type: string;
  hidden: boolean;
  tipVersionId?: string;
}

export interface ApsVersion {
  id: string;
  name: string;
  versionNumber: number;
  createTime?: string;
  lastModifiedTime?: string;
  storageSize?: number;
  fileType?: string;
}

export async function listHubs(auth: AuthProvider): Promise<ApsHub[]> {
  const client = new DataManagementClient({ authenticationProvider: toSdkAuth(auth) });
  const resp = await callSdk(() => client.getHubs(), 'GET', '/project/v1/hubs', auth);
  return (resp.data ?? []).map((h) => ({
    id: h.id ?? '',
    name: h.attributes?.name ?? '',
    region: h.attributes?.region ?? '',
    type: h.attributes?.extension?.type ?? '',
  }));
}

export async function listProjects(
  auth: AuthProvider,
  hubId: string,
): Promise<ApsProject[]> {
  const client = new DataManagementClient({ authenticationProvider: toSdkAuth(auth) });
  const resp = await callSdk(
    () => client.getHubProjects(sdkId(hubId)),
    'GET',
    `/project/v1/hubs/${pathSegment(sdkId(hubId))}/projects`,
    auth,
  );
  return (resp.data ?? []).map((p) => {
    const status = p.attributes?.extension?.data?.projectType as string | undefined;
    return {
      id: p.id ?? '',
      name: p.attributes?.name ?? '',
      type: p.attributes?.extension?.type ?? '',
      ...(status !== undefined ? { status } : {}),
    };
  });
}

export async function listTopFolders(
  auth: AuthProvider,
  hubId: string,
  projectId: string,
): Promise<ApsFolder[]> {
  const client = new DataManagementClient({ authenticationProvider: toSdkAuth(auth) });
  const resp = await callSdk(
    () => client.getProjectTopFolders(sdkId(hubId), sdkId(projectId)),
    'GET',
    `/project/v1/hubs/${pathSegment(sdkId(hubId))}/projects/${pathSegment(sdkId(projectId))}/topFolders`,
    auth,
  );
  return (resp.data ?? []).map((f) => ({
    id: f.id ?? '',
    name: f.attributes?.displayName ?? f.attributes?.name ?? '',
    type: f.type,
    objectCount: f.attributes?.objectCount,
  }));
}

export async function getItem(
  auth: AuthProvider,
  projectId: string,
  itemId: string,
): Promise<ApsItem> {
  const client = new DataManagementClient({ authenticationProvider: toSdkAuth(auth) });
  const resp = await callSdk(
    () => client.getItem(sdkId(projectId), itemId),
    'GET',
    `/data/v1/projects/${pathSegment(sdkId(projectId))}/items/${pathSegment(itemId)}`,
    auth,
  );
  const item = resp.data;
  return {
    id: item?.id ?? '',
    name: item?.attributes?.displayName ?? '',
    type: item?.type ?? '',
    hidden: (item?.attributes as unknown as Record<string, unknown>)?.['hidden'] === true,
    ...(item?.relationships?.tip?.data?.id
      ? { tipVersionId: item.relationships.tip.data.id }
      : {}),
  };
}

export async function listItemVersions(
  auth: AuthProvider,
  projectId: string,
  itemId: string,
): Promise<ApsVersion[]> {
  const client = new DataManagementClient({ authenticationProvider: toSdkAuth(auth) });
  const resp = await callSdk(
    () => client.getItemVersions(sdkId(projectId), itemId),
    'GET',
    `/data/v1/projects/${pathSegment(sdkId(projectId))}/items/${pathSegment(itemId)}/versions`,
    auth,
  );
  return (resp.data ?? []).map((v) => ({
    id: v.id ?? '',
    name: v.attributes?.name ?? '',
    versionNumber: (v.attributes as unknown as Record<string, unknown>)?.['versionNumber'] as number ?? 0,
    ...(v.attributes?.createTime ? { createTime: String(v.attributes.createTime) } : {}),
    ...(v.attributes?.lastModifiedTime
      ? { lastModifiedTime: String(v.attributes.lastModifiedTime) }
      : {}),
    ...(v.attributes?.storageSize !== undefined
      ? { storageSize: v.attributes.storageSize }
      : {}),
    ...(v.attributes?.fileType ? { fileType: String(v.attributes.fileType) } : {}),
  }));
}

/**
 * Fetches the container IDs for ACC modules (reviews, issues, etc.)
 * from the DM project relationship map.
 */
export async function getProjectContainerIds(
  auth: AuthProvider,
  hubId: string,
  projectId: string,
): Promise<Record<string, string>> {
  const client = new DataManagementClient({ authenticationProvider: toSdkAuth(auth) });
  const resp = await callSdk(
    () => client.getProject(sdkId(hubId), sdkId(projectId)),
    'GET',
    `/project/v1/hubs/${pathSegment(sdkId(hubId))}/projects/${pathSegment(sdkId(projectId))}`,
    auth,
  );
  const relationships = (resp.data?.relationships ?? {}) as Record<
    string,
    { data?: { id?: string } }
  >;
  const ids: Record<string, string> = {};
  for (const [key, rel] of Object.entries(relationships)) {
    if (rel?.data?.id) ids[key] = rel.data.id;
  }
  return ids;
}

export async function listFolderContents(
  auth: AuthProvider,
  projectId: string,
  folderId: string,
): Promise<ApsFolder[]> {
  const client = new DataManagementClient({ authenticationProvider: toSdkAuth(auth) });
  const resp = await callSdk(
    () => client.getFolderContents(sdkId(projectId), folderId),
    'GET',
    `/data/v1/projects/${pathSegment(sdkId(projectId))}/folders/${pathSegment(folderId)}/contents`,
    auth,
  );
  return (resp.data ?? []).map((item) => ({
    id: item.id ?? '',
    name: item.attributes?.displayName ?? '',
    type: item.type,
  }));
}
