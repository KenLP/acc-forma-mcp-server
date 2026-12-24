import { pathSegment } from '../utils/path-segment.js';
import { apsRequest } from '../http/client.js';
import type { AuthProvider } from '../auth/index.js';
import { stripBPrefix } from '../utils/project-id.js';

const APS_BASE = 'https://developer.api.autodesk.com';

// ---- Types ----------------------------------------------------------------

export interface AdminProject {
  id: string;
  name: string;
  status: string;
  type?: string;
  startDate?: string;
  endDate?: string;
  jobNumber?: string;
  addressLine1?: string;
  city?: string;
  country?: string;
}

/** A member of the hub (account), from the HQ account-users endpoint. */
export interface AdminUser {
  /** The ACC user id: the `id` of the same person in a project user list. */
  id: string;
  /** The id Issues, RFIs and Reviews use for a person (`assignedTo`, `createdBy`). */
  autodeskId?: string;
  email: string;
  name: string;
  firstName?: string;
  lastName?: string;
  /** Default project role of the member. */
  roleId?: string;
  roleName?: string;
  /** Account-level access: account_admin | account_user | project_admin | project_user. */
  accessLevel?: string;
  status: string;
  companyId?: string;
  companyName?: string;
}

export interface AdminCompany {
  id: string;
  name: string;
  tradeType?: string;
  city?: string;
  country?: string;
  websiteUrl?: string;
}

export interface AdminPagination {
  limit: number;
  offset: number;
  totalResults: number;
}

/** Paging of the HQ account-users endpoint, which reports no total. */
export interface AdminUserPagination {
  limit: number;
  offset: number;
  /** True when the page came back full, so a further page may exist. */
  hasMore: boolean;
  nextOffset: number | null;
}

// ---- Row mapping ----------------------------------------------------------
//
// Projects and companies come from the Construction Admin API: an envelope
// `{ pagination, results }` with camelCase rows, answered to both SSA and 2LO. Hub users
// exist only on the older HQ API: a BARE ARRAY of snake_case rows, 2LO only (SSA → 403),
// `limit` ≤ 100, no total. All four hub tools used the HQ paths while reading the envelope
// shape, so every list came back empty and the detail view lost its camelCase fields
// (verified live 2026-11-06).

const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

/** Drop keys whose value is undefined, so optional fields are absent rather than `undefined`. */
function compact<T extends object>(o: { [K in keyof T]: T[K] | undefined }): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = v;
  return out as T;
}

/** Keep the fields the tools report; a raw project row also carries products, counts, images. */
export function toAdminProject(row: Record<string, unknown>): AdminProject {
  return compact<AdminProject>({
    id: str(row['id']) ?? '',
    name: str(row['name']) ?? '',
    status: str(row['status']) ?? '',
    type: str(row['type']),
    startDate: str(row['startDate']),
    endDate: str(row['endDate']),
    jobNumber: str(row['jobNumber']),
    addressLine1: str(row['addressLine1']),
    city: str(row['city']),
    country: str(row['country']),
  });
}

/** A company row keeps its location under `addresses[]`; the first one naming a place is used. */
export function toAdminCompany(row: Record<string, unknown>): AdminCompany {
  const addresses = Array.isArray(row['addresses'])
    ? (row['addresses'] as Array<Record<string, unknown>>)
    : [];
  const place = addresses.find((a) => str(a['city']) !== undefined || str(a['country']) !== undefined);
  return compact<AdminCompany>({
    id: str(row['id']) ?? '',
    name: str(row['name']) ?? '',
    tradeType: str(row['trade']),
    city: str(place?.['city']),
    country: str(place?.['country']),
    websiteUrl: str(row['websiteUrl']),
  });
}

/** HQ account-user row (snake_case) → AdminUser. `uid` is the Autodesk id other services use. */
export function toAdminUser(row: Record<string, unknown>): AdminUser {
  return compact<AdminUser>({
    id: str(row['id']) ?? '',
    autodeskId: str(row['uid']),
    email: str(row['email']) ?? '',
    name: str(row['name']) ?? '',
    firstName: str(row['first_name']),
    lastName: str(row['last_name']),
    roleId: str(row['default_role_id']),
    roleName: str(row['default_role']),
    accessLevel: str(row['role']),
    status: str(row['status']) ?? '',
    companyId: str(row['company_id']),
    companyName: str(row['company_name']),
  });
}

/** Paging for a bare-array page: a full page means there may be more. */
export function userPagination(limit: number, offset: number, rows: number): AdminUserPagination {
  const hasMore = rows > 0 && rows >= limit;
  return { limit, offset, hasMore, nextOffset: hasMore ? offset + rows : null };
}

type RawRows = Array<Record<string, unknown>>;
interface RawEnvelope {
  results?: RawRows;
  pagination?: Partial<AdminPagination>;
}

function envelopePagination(raw: RawEnvelope, rows: number): AdminPagination {
  return {
    limit: raw.pagination?.limit ?? rows,
    offset: raw.pagination?.offset ?? 0,
    totalResults: raw.pagination?.totalResults ?? rows,
  };
}

// ---- API calls ------------------------------------------------------------

export async function adminListProjects(
  auth: AuthProvider,
  hubId: string,
  /** `status`: active | pending | archived | suspended (`inactive` is rejected with 400). */
  params?: { limit?: number; offset?: number; status?: string },
): Promise<{ results: AdminProject[]; pagination: AdminPagination }> {
  const accountId = stripBPrefix(hubId);
  const raw = await apsRequest<RawEnvelope>(
    auth,
    `/construction/admin/v1/accounts/${pathSegment(accountId)}/projects`,
    {
      baseUrl: APS_BASE,
      params: {
        limit: params?.limit,
        offset: params?.offset,
        ...(params?.status !== undefined ? { 'filter[status]': params.status } : {}),
      },
    },
  );
  const rows = raw.results ?? [];
  return { results: rows.map(toAdminProject), pagination: envelopePagination(raw, rows.length) };
}

export async function adminGetProject(
  auth: AuthProvider,
  hubId: string,
  projectId: string,
): Promise<AdminProject> {
  const accountId = stripBPrefix(hubId);
  // The hub id is not part of this path; reject a malformed one before any request is sent.
  pathSegment(accountId);
  const pid = stripBPrefix(projectId);
  const row = await apsRequest<Record<string, unknown>>(
    auth,
    `/construction/admin/v1/projects/${pathSegment(pid)}`,
    { baseUrl: APS_BASE },
  );
  // The endpoint is addressed by project alone, so the hub the caller named (the one the
  // allow-list checked) is confirmed against the account id on the project itself.
  if (str(row['accountId']) !== accountId) {
    throw new Error(`Project ${projectId} does not belong to hub ${hubId}.`);
  }
  return toAdminProject(row);
}

/** HQ accepts at most this many users per page (a larger `limit` is a 400). */
export const ADMIN_USERS_MAX_LIMIT = 100;

export async function adminListUsers(
  auth: AuthProvider,
  hubId: string,
  params?: { limit?: number; offset?: number },
): Promise<{ results: AdminUser[]; pagination: AdminUserPagination }> {
  const accountId = stripBPrefix(hubId);
  const limit = Math.min(params?.limit ?? 50, ADMIN_USERS_MAX_LIMIT);
  const offset = params?.offset ?? 0;
  const raw = await apsRequest<RawRows | RawEnvelope>(auth, `/hq/v1/accounts/${pathSegment(accountId)}/users`, {
    baseUrl: APS_BASE,
    params: { limit, offset },
  });
  const rows = Array.isArray(raw) ? raw : (raw.results ?? []);
  return { results: rows.map(toAdminUser), pagination: userPagination(limit, offset, rows.length) };
}

export async function adminListCompanies(
  auth: AuthProvider,
  hubId: string,
  params?: { limit?: number; offset?: number },
): Promise<{ results: AdminCompany[]; pagination: AdminPagination }> {
  const accountId = stripBPrefix(hubId);
  const raw = await apsRequest<RawEnvelope>(
    auth,
    `/construction/admin/v1/accounts/${pathSegment(accountId)}/companies`,
    { baseUrl: APS_BASE, params: { limit: params?.limit, offset: params?.offset } },
  );
  const rows = raw.results ?? [];
  return { results: rows.map(toAdminCompany), pagination: envelopePagination(raw, rows.length) };
}
