import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AuthProvider } from '../../../src/auth/index.js';
import { listIssueAttachments, listRootCauses } from '../../../src/apis/issues.js';

const pid = 'aaaaaaaa-1111-4222-8333-000000000000';
const issueId = 'bbbbbbbb-1111-4222-8333-000000000000';
const auth = { getAccessToken: () => Promise.resolve('mock') } as unknown as AuthProvider;

function stubFetch(body: unknown): string[] {
  const urls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string | URL) => {
      urls.push(String(url));
      return Promise.resolve(
        new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } }),
      );
    }),
  );
  return urls;
}

afterEach(() => vi.unstubAllGlobals());

describe('listRootCauses', () => {
  it('reads issue-root-cause-categories with the nested causes included', async () => {
    const urls = stubFetch({
      results: [
        { id: 'c1', title: 'Design', isActive: true, rootCauses: [{ id: 'r1', title: 'Error', isActive: true }] },
        { id: 'c2', title: 'Empty' },
      ],
    });
    expect(await listRootCauses(auth, `b.${pid}`)).toEqual([
      { id: 'c1', title: 'Design', rootCauses: [{ id: 'r1', title: 'Error' }] },
      { id: 'c2', title: 'Empty', rootCauses: [] },
    ]);
    const url = new URL(urls[0] ?? '');
    expect(url.pathname).toBe(`/construction/issues/v1/projects/${pid}/issue-root-cause-categories`);
    expect(url.searchParams.get('include')).toBe('rootcauses');
  });
});

describe('listIssueAttachments', () => {
  const raw = (n: number, extra: object = {}): object => ({
    attachmentId: `a${n}`,
    displayName: `photo-${n}.jpg`,
    fileName: `file-${n}.jpg`,
    attachmentType: 'issue-attachment',
    lineageUrn: `lineage-${n}`,
    versionUrn: `version-${n}`,
    createdBy: 'USER',
    createdOn: '2026-01-02T03:04:05.000Z',
    isDeleted: false,
    ...extra,
  });

  it('sends no paging parameters, maps the fields and pages locally', async () => {
    const urls = stubFetch({ attachments: [raw(1), raw(2, { isDeleted: true }), raw(3), raw(4)] });
    const page = await listIssueAttachments(auth, pid, issueId, { limit: 1, offset: 1 });
    expect(page).toEqual({
      results: [
        {
          id: 'a3',
          name: 'photo-3.jpg',
          urn: 'version-3',
          attachmentType: 'issue-attachment',
          createdBy: 'USER',
          createdAt: '2026-01-02T03:04:05.000Z',
        },
      ],
      pagination: { totalResults: 3, limit: 1, offset: 1 },
    });
    const url = new URL(urls[0] ?? '');
    expect(url.pathname).toBe(`/construction/issues/v1/projects/${pid}/attachments/${issueId}/items`);
    expect(url.search).toBe('');
  });

  it('falls back to the file name and lineage URN', async () => {
    stubFetch({ attachments: [raw(1, { displayName: null, versionUrn: null })] });
    const { results } = await listIssueAttachments(auth, pid, issueId);
    expect(results[0]).toMatchObject({ name: 'file-1.jpg', urn: 'lineage-1' });
  });
});
