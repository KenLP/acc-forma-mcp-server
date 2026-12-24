import { describe, it, expect, vi, beforeEach } from 'vitest';
import { z } from 'zod';
import type { MutationToolDef, ToolContext } from '../../../../src/tools/_types.js';
import type { Env } from '../../../../src/config/env.js';

// NOTE on mock strategy: vi.mock(...) factories are hoisted above this file's
// top-level declarations, so a factory that closes over a variable declared
// later in the file only works by accident of *when* the mocked module is
// first imported. This suite instead follows the pattern already used in
// tests/unit/tools/wrap/audit-fail-closed.spec.ts: vi.doMock() (NOT hoisted)
// inside each test, after the captured variables it references already
// exist, plus vi.resetModules() in beforeEach so every test gets a fresh
// _wrap.js (and therefore a fresh in-memory token/idempotency store).

function makeEnv(): Env {
  return {
    APS_CLIENT_ID: 'test-client',
    APS_CLIENT_SECRET: 'test-secret',
    APS_AUTH_MODE: 'ssa',
    APS_REGION: 'US',
    SSA_ID: 'test-ssa',
    SSA_KEY_ID: 'key-id',
    SSA_KEY_PATH: '/tmp/key.pem',
    FORMA_ALLOWED_HUBS: '*',
    FORMA_ALLOWED_PROJECTS: '*',
    FORMA_MUTATION_MODE: 'preview_required',
    FORMA_READONLY: false,
    FORMA_AUDIT_FAIL_CLOSED: false,
    FORMA_AUDIT_DIR: '/tmp/test-audit',
    FORMA_AUDIT_INDEX: 'none',
    FORMA_AUDIT_INCLUDE_READS: true,
    FORMA_AUDIT_RETENTION_DAYS: 90,
    FORMA_PERSISTENCE_MODE: 'memory',
    FORMA_DB_PATH: '/tmp/test-state.db',
    FORMA_RATE_CONFIG_PATH: undefined,
    FORMA_APPROVAL_TOKEN_TTL: 300,
    LOG_LEVEL: 'info',
    LOG_PRETTY: false,
  } as unknown as Env;
}

const schema = z.object({ project_id: z.string(), title: z.string() });
type Input = z.infer<typeof schema>;

// Tool name deliberately does NOT match any key in DEFAULT_RATE_CONFIG
// (src/safety/rate-governance.ts) so rate governance never engages.
function makeTool(
  executeMock: ReturnType<typeof vi.fn>,
  opts?: { requiredAuthModes?: MutationToolDef<typeof schema>['requiredAuthModes'] },
): MutationToolDef<typeof schema> {
  return {
    name: 'test_mutation',
    title: 'Test Mutation',
    description: 'Test mutation tool for the wrapMutationTool pipeline',
    kind: 'mutation',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    scopes: ['data:write'],
    scope: { kind: 'dm' },
    ...(opts?.requiredAuthModes ? { requiredAuthModes: opts.requiredAuthModes } : {}),
    inputSchema: schema,
    getProjectId: (input: Input) => input.project_id,
    buildPreview: vi.fn().mockImplementation((input: Input) =>
      Promise.resolve({
        method: 'POST',
        url: 'https://developer.api.autodesk.com/x',
        body: { title: input.title },
        sideEffects: [],
        businessRulesPassed: [],
        executePayload: { title: input.title },
      }),
    ),
    execute: executeMock as unknown as MutationToolDef<typeof schema>['execute'],
  };
}

function makeCtx(env: Env): ToolContext {
  return {
    auth: { getAccessToken: vi.fn().mockResolvedValue('tok'), getScopes: vi.fn().mockReturnValue([]) },
    env,
  };
}

const BASE = { project_id: 'p1', title: 'hello' };

describe('wrapMutationTool — mutation pipeline (Task 8)', () => {
  let auditEntries: unknown[];

  beforeEach(() => {
    vi.resetModules();
    auditEntries = [];
  });

  /**
   * Mocks env + audit-log for this test, then dynamically imports a fresh
   * _wrap.js and returns a wrapped handler bound to a fresh in-memory token
   * store. Must be called after `auditEntries` above has been (re)assigned.
   */
  async function loadWrapped(
    env: Env,
    executeMock: ReturnType<typeof vi.fn>,
    opts?: { requiredAuthModes?: MutationToolDef<typeof schema>['requiredAuthModes'] },
  ): Promise<(input: Record<string, unknown>) => Promise<import('../../../../src/tools/_types.js').McpToolResult>> {
    vi.doMock('../../../../src/config/env.js', () => ({ env }));
    vi.doMock('../../../../src/safety/audit-log.js', () => ({
      appendAuditEntry: (entry: unknown) => {
        auditEntries.push(entry);
      },
      AuditPersistenceError: class extends Error {},
    }));

    const { wrapMutationTool } = await import('../../../../src/tools/_wrap.js');
    return wrapMutationTool(makeTool(executeMock, opts), makeCtx(env)) as unknown as (
      input: Record<string, unknown>,
    ) => Promise<import('../../../../src/tools/_types.js').McpToolResult>;
  }

  it('dry_run returns an approval token; the audit log holds only its fingerprint, never the live token', async () => {
    const exec = vi.fn();
    const handler = await loadWrapped(makeEnv(), exec);

    const res = await handler({ ...BASE, dry_run: true });

    const token = (res.structuredContent as Record<string, unknown>)['approval_token'] as string;
    expect(token).toMatch(/^appr_/);
    expect(exec).not.toHaveBeenCalled();

    const auditJson = JSON.stringify(auditEntries);
    expect(auditJson).not.toContain(token); // live token never audited
    expect(auditJson).toContain('approval_token_fp'); // fingerprint is
  });

  it('an auth-mode denial is audited as denied_auth_mode and tool.execute never runs', async () => {
    const exec = vi.fn();
    // makeEnv() sets APS_AUTH_MODE: 'ssa'; requiring '3lo' guarantees a mismatch.
    const handler = await loadWrapped(makeEnv(), exec, { requiredAuthModes: ['3lo'] });

    const res = await handler({ ...BASE, dry_run: true });

    expect(res.isError).toBe(true);
    expect(exec).not.toHaveBeenCalled();

    const entry = (auditEntries as Array<{ stage?: string }>).find((e) => e.stage === 'denied_auth_mode');
    expect(entry, 'a denied_auth_mode audit entry must exist').toBeDefined();
  });

  it('execute without an approval_token is rejected before tool.execute() runs, audited as denied_missing_approval', async () => {
    const exec = vi.fn();
    const handler = await loadWrapped(makeEnv(), exec);

    const res = await handler({ ...BASE, dry_run: false });

    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toContain('approval_token is required');
    expect(exec).not.toHaveBeenCalled();

    const entry = (auditEntries as Array<{ stage?: string }>).find(
      (e) => e.stage === 'denied_missing_approval',
    );
    expect(entry, 'a denied_missing_approval audit entry must exist').toBeDefined();
  });

  it('a consumed/invalid approval_token is audited as denied_approval, not failed_api', async () => {
    const exec = vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });
    const handler = await loadWrapped(makeEnv(), exec);

    const preview = await handler({ ...BASE, dry_run: true });
    const token = (preview.structuredContent as Record<string, unknown>)['approval_token'] as string;

    await handler({ ...BASE, dry_run: false, approval_token: token });
    // Token is single-use — this second call must be rejected as a bad approval.
    const again = await handler({ ...BASE, dry_run: false, approval_token: token });

    expect(again.isError).toBe(true);

    const deniedEntry = (auditEntries as Array<{ stage?: string }>).find((e) => e.stage === 'denied_approval');
    expect(deniedEntry, 'a denied_approval audit entry must exist').toBeDefined();
    expect(
      (auditEntries as Array<{ stage?: string }>).some((e) => e.stage === 'failed_api'),
      'must not be recorded as a plain API failure',
    ).toBe(false);
  });

  it('preview -> execute with the issued token succeeds exactly once; the token is single-use', async () => {
    const exec = vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });
    const handler = await loadWrapped(makeEnv(), exec);

    const preview = await handler({ ...BASE, dry_run: true });
    const token = (preview.structuredContent as Record<string, unknown>)['approval_token'] as string;

    const res = await handler({ ...BASE, dry_run: false, approval_token: token });
    expect(res.isError).toBeFalsy();
    expect(exec).toHaveBeenCalledTimes(1);

    // Reusing the same (now-consumed) token must fail.
    const again = await handler({ ...BASE, dry_run: false, approval_token: token });
    expect(again.isError).toBe(true);
  });

  it('execute() receives the SAME executePayload buildPreview() produced this request (A2)', async () => {
    const exec = vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });
    const handler = await loadWrapped(makeEnv(), exec);

    const preview = await handler({ ...BASE, dry_run: true });
    const token = (preview.structuredContent as Record<string, unknown>)['approval_token'] as string;
    await handler({ ...BASE, dry_run: false, approval_token: token });

    expect(exec).toHaveBeenCalledTimes(1);
    // Third argument is the exact executePayload buildPreview() returned for this input —
    // see makeTool() above, where buildPreview's executePayload is `{ title: input.title }`.
    expect(exec.mock.calls[0]?.[2]).toEqual({ title: BASE.title });
  });

  it('audit entry for the executed mutation is a summary, not the raw structuredContent (A3)', async () => {
    // Simulates a real mutation tool's result shape: an id/status the audit is allowed to
    // keep, alongside free-text business content it must not (see summarizeForAudit).
    const exec = vi.fn().mockResolvedValue({
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: {
        issue: {
          id: 'issue-001',
          status: 'open',
          title: 'Confidential tenant complaint about unit 4B',
          description: 'Full free-text description that must not be audited verbatim.',
        },
      },
    });
    const handler = await loadWrapped(makeEnv(), exec);

    const preview = await handler({ ...BASE, dry_run: true });
    const token = (preview.structuredContent as Record<string, unknown>)['approval_token'] as string;
    await handler({ ...BASE, dry_run: false, approval_token: token });

    const executedEntry = (
      auditEntries as Array<{ stage?: string; outputSummary?: unknown }>
    ).find((e) => e.stage === 'executed');
    expect(executedEntry, 'an executed audit entry must exist').toBeDefined();

    const summary = executedEntry!.outputSummary as { issue: Record<string, unknown> };
    expect(summary.issue['id']).toBe('issue-001');
    expect(summary.issue['status']).toBe('open');
    expect(summary.issue['title']).toBeUndefined();
    expect(summary.issue['description']).toBeUndefined();
    expect(JSON.stringify(executedEntry)).not.toContain('Confidential tenant complaint');
    expect(JSON.stringify(executedEntry)).not.toContain('Full free-text description');
  });

  it('reusing an idempotency_key for a different payload is rejected, audited as denied_idempotency', async () => {
    const exec = vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });
    const handler = await loadWrapped(makeEnv(), exec);

    const p1 = await handler({ ...BASE, dry_run: true });
    const t1 = (p1.structuredContent as Record<string, unknown>)['approval_token'] as string;
    await handler({ ...BASE, dry_run: false, approval_token: t1, idempotency_key: 'K1' });

    const p2 = await handler({ ...BASE, title: 'DIFFERENT', dry_run: true });
    const t2 = (p2.structuredContent as Record<string, unknown>)['approval_token'] as string;
    const res = await handler({
      ...BASE,
      title: 'DIFFERENT',
      dry_run: false,
      approval_token: t2,
      idempotency_key: 'K1',
    });

    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toContain('different operation');

    const deniedEntry = (auditEntries as Array<{ stage?: string }>).find(
      (e) => e.stage === 'denied_idempotency',
    );
    expect(deniedEntry, 'a denied_idempotency audit entry must exist').toBeDefined();
    expect(
      (auditEntries as Array<{ stage?: string }>).some((e) => e.stage === 'failed_api'),
      'must not be recorded as a plain API failure',
    ).toBe(false);
  });

  it('a repeated idempotency_key with the SAME payload returns the cached result, audited as idempotent_replay, and tool.execute runs only once', async () => {
    const exec = vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });
    const handler = await loadWrapped(makeEnv(), exec);

    const p1 = await handler({ ...BASE, dry_run: true });
    const t1 = (p1.structuredContent as Record<string, unknown>)['approval_token'] as string;
    const first = await handler({ ...BASE, dry_run: false, approval_token: t1, idempotency_key: 'K1' });
    expect(first.isError).toBeFalsy();
    expect(exec).toHaveBeenCalledTimes(1);

    // Re-preview to get a fresh, valid token for the SAME payload, then replay with the
    // same idempotency_key — the cached result must come back without a second execute().
    const p2 = await handler({ ...BASE, dry_run: true });
    const t2 = (p2.structuredContent as Record<string, unknown>)['approval_token'] as string;
    const second = await handler({ ...BASE, dry_run: false, approval_token: t2, idempotency_key: 'K1' });

    expect(second.isError).toBeFalsy();
    expect(exec).toHaveBeenCalledTimes(1); // no re-execution

    const replayEntry = (auditEntries as Array<{ stage?: string }>).find(
      (e) => e.stage === 'idempotent_replay',
    );
    expect(replayEntry, 'an idempotent_replay audit entry must exist').toBeDefined();
  });

  it('a mutation whose request never got a response is audited as outcome_unknown, not failed_api', async () => {
    // A timeout mid-mutation means APS may or may not have applied the change. Recording
    // that as a plain failure would tell the reader the opposite of the truth.
    const { ApsIndeterminateError } = await import('../../../../src/http/errors.js');
    const exec = vi
      .fn()
      .mockRejectedValue(
        new ApsIndeterminateError('POST', 'https://developer.api.autodesk.com/x', 'aborted'),
      );
    const handler = await loadWrapped(makeEnv(), exec);

    const prev = await handler({ ...BASE, dry_run: true });
    const token = (prev.structuredContent as Record<string, unknown>)['approval_token'] as string;
    const res = await handler({ ...BASE, dry_run: false, approval_token: token });

    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toMatch(/may or may not have applied/i);

    const executeEntry = (auditEntries as Array<{ stage?: string }>).find(
      (e) => e.stage === 'outcome_unknown',
    );
    expect(executeEntry, 'an outcome_unknown audit entry must exist').toBeDefined();
    expect(
      (auditEntries as Array<{ stage?: string }>).some((e) => e.stage === 'failed_api'),
      'must not also be recorded as a clean failure',
    ).toBe(false);
  });
});
