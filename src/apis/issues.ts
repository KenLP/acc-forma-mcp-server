import { pathSegment } from '../utils/path-segment.js';
import { apsRequest } from '../http/client.js';
import type { AuthProvider } from '../auth/index.js';
import { stripBPrefix } from '../utils/project-id.js';

const APS_BASE = 'https://developer.api.autodesk.com';

// ---- Types ----------------------------------------------------------------

export interface IssueSubtype {
  id: string;
  title: string;
  /** APS returns isActive per subtype; inactive subtypes are rejected by POST /issues. */
  isActive: boolean;
}

export interface IssueType {
  id: string;
  title: string;
  subtypes: IssueSubtype[];
}

export interface Issue {
  id: string;
  displayId?: number;
  title: string;
  status: string;
  issueTypeId: string;
  issueSubtypeId: string;
  assignedTo?: string;
  assignedToType?: 'user' | 'company' | 'role';
  dueDate?: string;
  startDate?: string;
  description?: string;
  createdBy?: string;
  createdAt?: string;
  updatedBy?: string;
  updatedAt?: string;
  closedBy?: string;
  closedAt?: string;
  locationId?: string;
  subLocationId?: string;
  rootCauseId?: string;
  published?: boolean;
  linkedDocuments?: LinkedDocument[];
  customAttributes?: Array<{ attributeDefinitionId: string; value: unknown }>;
  /** Only returned by GET /issues/{id} — what fields the caller may PATCH. */
  permittedAttributes?: string[];
  /** Only returned by GET /issues/{id} — valid status transitions from current state. */
  permittedStatuses?: string[];
}

export interface RootCause {
  id: string;
  title: string;
  rootCauses: Array<{ id: string; title: string }>;
}

/**
 * Pushpin / model element link on an issue. Field shape matches APS POST
 * /construction/issues/v1/.../issues `linkedDocuments[]`. Inner field names
 * are camelCase to match the API contract 1:1 (so callers can forward
 * Forma Viewer state verbatim without renaming keys).
 *
 * Three pin flavours, each with a distinct coordinate contract:
 *  - `ThreeDVectorPushpin` / `TwoDVectorPushpin` (with `is3D: true`) — 3D model pins.
 *    `position` is a 3D viewer-space point `{x, y, z}` (global − globalOffset).
 *  - `TwoDRasterPushpin` — pins on a 2D PDF sheet rendered in ACC Docs. `position`
 *    is NORMALIZED `{x, y}` in 0–1, top-left origin, NO z. `details.viewable.viewableId`
 *    must reference an **ACC Docs-native viewable** (e.g. "Layout1") — Model Derivative
 *    SVF2 GUIDs are rejected by the markups service. `placements` carries the Docs
 *    origin context (`{ product: "docs", tool: "files" }`).
 */
export interface LinkedDocument {
  /**
   * 'TwoDVectorPushpin' / 'ThreeDVectorPushpin' for vector (model/sheet-point) pins,
   * 'TwoDRasterPushpin' for normalized pins on a rasterized 2D PDF sheet.
   */
  type: 'TwoDVectorPushpin' | 'ThreeDVectorPushpin' | 'TwoDRasterPushpin';
  /** Document lineage URN (item URN) of the file the pin attaches to. */
  urn: string;
  /** Version of the document the pin was created against. */
  createdAtVersion?: number;
  /**
   * Origin context for the pin. Required for `TwoDRasterPushpin` on a Docs PDF.
   * Must be `{ product: "docs", tool: "files" }` at the **top level** of the linked
   * document entry — NOT nested inside a `placements` array (which the API ignores).
   */
  originContext?: { product?: string; tool?: string; [k: string]: unknown };
  details?: {
    viewable?: {
      /** Model Derivative SVF2 viewable GUID — for vector/3D pins only. */
      guid?: string;
      name?: string;
      is3D?: boolean;
      /**
       * ACC Docs-native viewable id (e.g. "Layout1"). REQUIRED for TwoDRasterPushpin.
       * SVF2 GUIDs are NOT accepted by the markups service for raster PDF pins.
       */
      viewableId?: string;
    };
    /**
     * Pin position. For vector/3D pins: a viewer-space point `{x, y, z}`
     * (global − globalOffset; see src/apis/pushpin.ts). For TwoDRasterPushpin:
     * NORMALIZED `{x, y}` in 0–1 with top-left origin and no `z`.
     */
    position?: { x: number; y: number; z?: number };
    /** Forma Viewer dbId (SVF objectId) of the element the pin is anchored to. */
    objectId?: number;
    /** Revit UniqueId (AECDM "External ID" property) — the durable element anchor. */
    externalId?: string;
    /** Opaque viewer camera/section state passthrough (includes globalOffset). */
    viewerState?: Record<string, unknown>;
  };
}

export interface CreateIssuePayload {
  title: string;
  issueSubtypeId: string;
  status?: string;
  description?: string;
  assignedTo?: string;
  /** Required when assignedTo is set: 'user' | 'company' | 'role' */
  assignedToType?: 'user' | 'company' | 'role';
  dueDate?: string;
  locationId?: string;
  rootCauseId?: string;
  /** Whether the issue is visible to all project members (false = draft). */
  published?: boolean;
  /** Pushpin links to model documents/elements. Enables the "View in Model" deep link. */
  linkedDocuments?: LinkedDocument[];
  customAttributes?: Array<{ attributeDefinitionId: string; value: unknown }>;
}

// ---- API calls ------------------------------------------------------------

export async function listIssueTypes(
  auth: AuthProvider,
  projectId: string,
): Promise<IssueType[]> {
  const pid = stripBPrefix(projectId);
  const data = await apsRequest<{
    results: Array<{
      id: string;
      title: string;
      subtypes: Array<{ id: string; title: string; isActive?: boolean }>;
    }>;
  }>(auth, `/construction/issues/v1/projects/${pathSegment(pid)}/issue-types?include=subtypes`, {
    baseUrl: APS_BASE,
  });
  return (data.results ?? []).map((t) => ({
    id: t.id,
    title: t.title,
    subtypes: (t.subtypes ?? []).map((s) => ({
      id: s.id,
      title: s.title,
      // Default to true when APS omits the field, so legacy responses don't break create.
      isActive: s.isActive ?? true,
    })),
  }));
}

export async function listIssues(
  auth: AuthProvider,
  projectId: string,
  params?: {
    limit?: number;
    offset?: number;
    status?: string;
    assignedTo?: string;
  },
): Promise<{ results: Issue[]; pagination: { totalResults: number; limit: number; offset: number } }> {
  const pid = stripBPrefix(projectId);
  // `limit`/`offset` are plain query params, but ACC rejects a bare `status` with
  // `"status" is not allowed` — filters go through `filter[...]`. Verified live
  // 2026-08-12: `?status=open` → 400, `?filter[status]=open` → 200. A comma-separated
  // value matches any of the listed states.
  const query: Record<string, string | number | boolean | undefined> = {
    limit: params?.limit,
    offset: params?.offset,
  };
  if (params?.status !== undefined) query['filter[status]'] = params.status;
  if (params?.assignedTo !== undefined) query['filter[assignedTo]'] = params.assignedTo;

  return apsRequest(
    auth,
    `/construction/issues/v1/projects/${pathSegment(pid)}/issues`,
    { baseUrl: APS_BASE, params: query },
  );
}

export async function getIssue(
  auth: AuthProvider,
  projectId: string,
  issueId: string,
): Promise<Issue> {
  const pid = stripBPrefix(projectId);
  return apsRequest<Issue>(auth, `/construction/issues/v1/projects/${pathSegment(pid)}/issues/${pathSegment(issueId)}`, {
    baseUrl: APS_BASE,
  });
}

export async function createIssue(
  auth: AuthProvider,
  projectId: string,
  payload: CreateIssuePayload,
): Promise<Issue> {
  const pid = stripBPrefix(projectId);
  return apsRequest<Issue>(auth, `/construction/issues/v1/projects/${pathSegment(pid)}/issues`, {
    baseUrl: APS_BASE,
    method: 'POST',
    body: payload,
  });
}

export async function listRootCauses(
  auth: AuthProvider,
  projectId: string,
): Promise<RootCause[]> {
  const pid = stripBPrefix(projectId);
  // `/root-cause-categories` is 404. The nested `rootCauses[]` needs `include=rootcauses`.
  const data = await apsRequest<{ results?: RootCause[] }>(
    auth,
    `/construction/issues/v1/projects/${pathSegment(pid)}/issue-root-cause-categories`,
    { baseUrl: APS_BASE, params: { include: 'rootcauses' } },
  );
  return (data.results ?? []).map((c) => ({
    id: c.id,
    title: c.title,
    rootCauses: (c.rootCauses ?? []).map((r) => ({ id: r.id, title: r.title })),
  }));
}

export interface UpdateIssuePayload {
  title?: string;
  description?: string;
  status?: string;
  issueSubtypeId?: string;
  assignedTo?: string;
  assignedToType?: 'user' | 'company' | 'role';
  dueDate?: string;
  startDate?: string;
  locationId?: string;
  subLocationId?: string;
  rootCauseId?: string;
  customAttributes?: Array<{ attributeDefinitionId: string; value: unknown }>;
}

export async function updateIssue(
  auth: AuthProvider,
  projectId: string,
  issueId: string,
  payload: UpdateIssuePayload,
): Promise<Issue> {
  const pid = stripBPrefix(projectId);
  return apsRequest<Issue>(
    auth,
    `/construction/issues/v1/projects/${pathSegment(pid)}/issues/${pathSegment(issueId)}`,
    { baseUrl: APS_BASE, method: 'PATCH', body: payload },
  );
}

export interface IssueComment {
  id: string;
  body: string;
  createdBy?: string;
  createdAt?: string;
  updatedBy?: string;
  updatedAt?: string;
}

export async function listIssueComments(
  auth: AuthProvider,
  projectId: string,
  issueId: string,
  params?: { limit?: number; offset?: number },
): Promise<{ results: IssueComment[]; pagination: { totalResults: number; limit: number; offset: number } }> {
  const pid = stripBPrefix(projectId);
  return apsRequest(
    auth,
    `/construction/issues/v1/projects/${pathSegment(pid)}/issues/${pathSegment(issueId)}/comments`,
    { baseUrl: APS_BASE, params: params as Record<string, string | number | undefined> },
  );
}

export async function addIssueComment(
  auth: AuthProvider,
  projectId: string,
  issueId: string,
  body: string,
): Promise<IssueComment> {
  const pid = stripBPrefix(projectId);
  return apsRequest<IssueComment>(
    auth,
    `/construction/issues/v1/projects/${pathSegment(pid)}/issues/${pathSegment(issueId)}/comments`,
    { baseUrl: APS_BASE, method: 'POST', body: { body } },
  );
}

// ---- Users / permissions ----------------------------------------------------

/**
 * GET /issues/v1/projects/{id}/users/me. Shape recorded live 2026-11-12 for a project-admin
 * robot: no `name`/`email` (a service account has no ACC profile), permissions expressed as
 * `permissionLevels` plus per-action lists under `issues.new`. There are no boolean
 * `canCreateIssues`-style fields — an earlier version of this type assumed there were, so
 * the tool reported "✗ No" for every permission whatever the real grant.
 */
export interface IssueUserProfile {
  id?: string;
  name?: string | null;
  email?: string | null;
  isProjectAdmin?: boolean;
  /** Coarse grant, e.g. ["read","create","write"]. */
  permissionLevels?: string[];
  issues?: {
    new?: {
      /** e.g. "add_comment", "add_attachment", "assign_all", "upsert_pin". */
      permittedActions?: string[];
      permittedStatuses?: string[];
      permittedAttributes?: string[];
    };
  };
}

export interface IssuePermissions {
  projectAdmin: boolean;
  createIssues: boolean;
  updateIssues: boolean;
  addComments: boolean;
}

/** What the calling identity may do with issues, derived from the /users/me body. */
export function issuePermissions(profile: IssueUserProfile): IssuePermissions {
  const levels = profile.permissionLevels ?? [];
  const actions = profile.issues?.new?.permittedActions ?? [];
  return {
    projectAdmin: profile.isProjectAdmin === true,
    createIssues: levels.includes('create'),
    updateIssues: levels.includes('write'),
    addComments: actions.includes('add_comment'),
  };
}

export async function getIssueUserMe(
  auth: AuthProvider,
  projectId: string,
): Promise<IssueUserProfile> {
  const pid = stripBPrefix(projectId);
  return apsRequest<IssueUserProfile>(
    auth,
    `/construction/issues/v1/projects/${pathSegment(pid)}/users/me`,
    { baseUrl: APS_BASE },
  );
}

// ---- Custom attribute definitions -------------------------------------------

export interface IssueAttrDefinition {
  id: string;
  title: string;
  type: string;
  dataType?: string;
  description?: string;
  /** Allowed values for enum-type attributes. */
  metadata?: { list?: Array<{ id: string; value: string }> };
}

/** Raw item as returned by ACC, before the id field is normalized. */
type RawAttrDefinition = Omit<IssueAttrDefinition, 'id'> & {
  id?: string;
  attributeDefinitionId?: string;
};

/**
 * The endpoint is `issue-attribute-definitions`, NOT `issues/attrs` — the latter
 * is routed by ACC to `issues/{issueId}` and rejected with
 * `"issueId" must be a valid GUID`, which is how this tool failed for its whole
 * life before 2026-08-12. Path verified live; the response envelope
 * (`{pagination, results}`) was verified too, but the per-item id field could not
 * be — the probe project has no custom attributes configured — so both spellings
 * ACC uses elsewhere are accepted rather than guessed at.
 */
export async function listIssueAttrs(
  auth: AuthProvider,
  projectId: string,
): Promise<IssueAttrDefinition[]> {
  const pid = stripBPrefix(projectId);
  const data = await apsRequest<{ results: RawAttrDefinition[] }>(
    auth,
    `/construction/issues/v1/projects/${pathSegment(pid)}/issue-attribute-definitions`,
    { baseUrl: APS_BASE },
  );
  return (data.results ?? []).map((a) => ({
    ...a,
    id: a.id ?? a.attributeDefinitionId ?? '',
  }));
}

// ---- Attachments ------------------------------------------------------------

export interface IssueAttachment {
  id: string;
  name?: string;
  /** Data Management version URN, or the lineage URN when no version is given. */
  urn?: string;
  /** As reported by the API, e.g. 'issue-attachment'. */
  attachmentType?: string;
  createdBy?: string;
  createdAt?: string;
}

interface RawIssueAttachment {
  attachmentId: string;
  displayName?: string | null;
  fileName?: string | null;
  versionUrn?: string | null;
  lineageUrn?: string | null;
  attachmentType?: string | null;
  createdBy?: string | null;
  createdOn?: string | null;
  isDeleted?: boolean;
}

function toIssueAttachment(raw: RawIssueAttachment): IssueAttachment {
  const name = raw.displayName ?? raw.fileName;
  const urn = raw.versionUrn ?? raw.lineageUrn;
  return {
    id: raw.attachmentId,
    ...(name ? { name } : {}),
    ...(urn ? { urn } : {}),
    ...(raw.attachmentType ? { attachmentType: raw.attachmentType } : {}),
    ...(raw.createdBy ? { createdBy: raw.createdBy } : {}),
    ...(raw.createdOn ? { createdAt: raw.createdOn } : {}),
  };
}

/**
 * The endpoint returns every attachment in one response and rejects `limit` and `offset`
 * with a 400, so the page is cut here. Deleted attachments are left out.
 */
export async function listIssueAttachments(
  auth: AuthProvider,
  projectId: string,
  issueId: string,
  params?: { limit?: number; offset?: number },
): Promise<{ results: IssueAttachment[]; pagination: { totalResults: number; limit: number; offset: number } }> {
  const pid = stripBPrefix(projectId);
  const data = await apsRequest<{ attachments?: RawIssueAttachment[] }>(
    auth,
    `/construction/issues/v1/projects/${pathSegment(pid)}/attachments/${pathSegment(issueId)}/items`,
    { baseUrl: APS_BASE },
  );
  const all = (data.attachments ?? []).filter((a) => a.isDeleted !== true).map(toIssueAttachment);
  const limit = params?.limit ?? 50;
  const offset = params?.offset ?? 0;
  return {
    results: all.slice(offset, offset + limit),
    pagination: { totalResults: all.length, limit, offset },
  };
}
