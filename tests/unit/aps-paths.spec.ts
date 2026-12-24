import { afterEach, expect, it, vi } from 'vitest';
import type { AuthProvider } from '../../src/auth/index.js';
import { getIssue, addIssueComment } from '../../src/apis/issues.js';
import { adminGetProject } from '../../src/apis/admin.js';
import { getItem } from '../../src/apis/data-management.js';
import { getReview } from '../../src/apis/reviews.js';
import { getLatestModelSetVersion } from '../../src/apis/model-coordination.js';
import { getMdManifest } from '../../src/apis/model-derivative.js';
import { getVersionDiff } from '../../src/apis/model-properties.js';
import { getServiceAccount } from '../../src/apis/ssa-admin.js';
import { deleteHook } from '../../src/apis/webhooks.js';
import { getIssueTool } from '../../src/tools/issues/get.js';

const sdkItem = vi.hoisted(() => vi.fn(() => Promise.resolve({ data: {} })));
vi.mock('@aps_sdk/data-management', () => ({
  DataManagementClient: class {
    getItem = sdkItem;
  },
}));

const pid = 'aaaaaaaa-1111-4222-8333-000000000000';
const token = vi.fn(() => Promise.resolve('mock'));
const auth = { getAccessToken: token } as unknown as AuthProvider;
const calls = [
  (id: string) => getServiceAccount(auth, id),
  (id: string) => deleteHook(auth, 'dm.version.added', id),
  (id: string) => getIssue(auth, pid, id),
  (id: string) => addIssueComment(auth, pid, id, 'test'),
  (id: string) => adminGetProject(auth, id, pid),
  (id: string) => getReview(auth, pid, id),
  (id: string) => getLatestModelSetVersion(auth, pid, id),
  (id: string) => getMdManifest(auth, id),
  (id: string) => getVersionDiff(auth, pid, id),
  (id: string) => getItem(auth, pid, id),
  (id: string) => getItem(auth, id, 'urn:adsk.wipprod:dm.lineage:test'),
];
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it.each(['', '.', '..', '../', '..\\', '%2e%2e', '.\t.', '.\n.', '?', '#'])(
  'rejects unsafe IDs before transport: %j',
  async (id) => {
    const request = vi.fn(() => Promise.resolve(new Response('{}')));
    vi.stubGlobal('fetch', request);
    for (const call of calls) {
      await expect(call(id)).rejects.toThrow(/path segment/i);
    }
    expect(sdkItem).not.toHaveBeenCalled();
    expect(token).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  },
);

it('accepts only supported project identifiers and GUID issue IDs', () => {
  const schema = getIssueTool.inputSchema;
  for (const project_id of [pid, 'b.' + pid, 'urn:adsk.workspace:env.project:' + pid]) {
    expect(schema.safeParse({ project_id, issue_id: pid }).success).toBe(true);
  }
  expect(schema.safeParse({ project_id: 'urn:x:' + pid, issue_id: pid }).success).toBe(false);
  expect(schema.safeParse({ project_id: pid, issue_id: 'invalid' }).success).toBe(false);
});

it('preserves a valid project and encodes each resource ID once', async () => {
  const request = vi.fn((_url: unknown) => Promise.resolve(new Response('{}')));
  vi.stubGlobal('fetch', request);
  await getIssue(auth, 'b.' + pid, pid);
  await getReview(auth, pid, 'review:1');
  expect(String(request.mock.calls[0]?.[0])).toContain('/projects/' + pid + '/issues/' + pid);
  expect(String(request.mock.calls[1]?.[0])).toContain('/projects/' + pid + '/reviews/review%3A1');
});

it('passes raw item URNs and a normalized workspace ID to the SDK', async () => {
  const item = 'urn:adsk.wipprod:dm.lineage:test';
  await getItem(auth, 'urn:adsk.workspace:env.project:' + pid, item);
  expect(sdkItem).toHaveBeenCalledWith('b.' + pid, item);
});
