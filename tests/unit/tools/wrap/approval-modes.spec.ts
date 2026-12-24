import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { ToolContext, MutationToolDef } from '../../../../src/tools/_types.js';
import { wrapMutationTool } from '../../../../src/tools/_wrap.js';
import { buildServer } from '../../../../src/server.js';
import { toolRegistry } from '../../../../src/tools/_registry.js';
import { appendAuditEntry, AuditPersistenceError } from '../../../../src/safety/audit-log.js';

vi.mock('../../../../src/config/env.js', () => ({
  env: { FORMA_ALLOWED_HUBS: '*', FORMA_ALLOWED_PROJECTS: '*' },
}));
vi.mock('../../../../src/tools/_registry.js', () => ({ toolRegistry: [] }));
vi.mock('../../../../src/tools/_setup-registry.js', () => ({ setupToolRegistry: [] }));
vi.mock('../../../../src/safety/audit-log.js', async (original) => ({
  ...(await original<typeof import('../../../../src/safety/audit-log.js')>()),
  appendAuditEntry: vi.fn(),
}));

const schema = z.object({});
const execute = vi.fn(() => Promise.resolve({ content: [{ type: 'text' as const, text: 'ok' }] }));
const tool: MutationToolDef<typeof schema> = {
  name: 'mode_test',
  title: 'Mode test',
  description: 'Offline',
  kind: 'mutation',
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  scopes: [],
  scope: { kind: 'no-resource' },
  inputSchema: schema,
  execute,
  buildPreview: () =>
    Promise.resolve({
      method: 'POST',
      url: 'https://example.invalid',
      body: {},
      sideEffects: [],
      businessRulesPassed: [],
      executePayload: { toolName: 'mode_test' },
    }),
};
toolRegistry.push(tool as (typeof toolRegistry)[number]);
const ctx = {
  env: { APS_AUTH_MODE: 'ssa', FORMA_APPROVAL_TOKEN_TTL: 300, FORMA_AUDIT_FAIL_CLOSED: true },
} as ToolContext;
const direct = wrapMutationTool(tool, ctx);
const audit = vi.mocked(appendAuditEntry);

it.each(['wrapper', 'sdk'])(
  'checks all mode, flag and token combinations through %s',
  async (channel) => {
    const server = buildServer(ctx);
    const client = new Client({ name: 'test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(a);
      await client.connect(b);
      for (const mode of ['preview_required', 'client_approval_only', 'readonly'] as const) {
        for (const flag of [true, false, undefined]) {
          for (const token of ['valid', 'invalid', 'absent']) {
            ctx.env.FORMA_MUTATION_MODE = 'preview_required';
            const preview = await direct({ dry_run: true });
            const valid = String(preview.structuredContent?.['approval_token']);
            ctx.env.FORMA_MUTATION_MODE = mode;
            const args = {
              ...(flag === undefined ? {} : { dry_run: flag }),
              ...(token === 'absent' ? {} : { approval_token: token === 'valid' ? valid : 'bad' }),
            };
            execute.mockClear();
            audit.mockClear();
            const result =
              channel === 'sdk'
                ? await client.callTool({ name: tool.name, arguments: args })
                : await direct(args);
            const write =
              flag === false &&
              (mode === 'client_approval_only' ||
                (mode === 'preview_required' && token === 'valid'));
            const isPreview = mode !== 'readonly' && flag !== false;
            if (mode === 'readonly') {
              expect(audit.mock.calls.map(([e]) => e.stage)).toEqual(['denied_readonly']);
              expect(result.structuredContent).toBeUndefined();
            }
            expect(execute, [channel, mode, flag, token].join('/')).toHaveBeenCalledTimes(
              write ? 1 : 0,
            );
            expect(Boolean(result.isError)).toBe(!write && !isPreview);
            if (isPreview) expect(result.structuredContent).toHaveProperty('approval_token');
            if (write)
              expect(audit.mock.calls.map(([e]) => e.stage)).toEqual(['executing', 'executed']);
          }
        }
      }
    } finally {
      await client.close();
      await server.close();
    }
  },
);

it('stops before execution if intent logging fails and frees the reservation for a new preview', async () => {
  ctx.env.FORMA_MUTATION_MODE = 'preview_required';
  execute.mockClear();
  const approve = async (): Promise<string> =>
    String((await direct({ dry_run: true })).structuredContent?.['approval_token']);
  const args = { dry_run: false, idempotency_key: 'intent-test', approval_token: await approve() };
  audit.mockImplementationOnce(() => {
    throw new AuditPersistenceError(new Error('full'));
  });
  const denied = await direct(args);
  expect(denied.content[0]?.text).toMatch(/preview again/i);
  expect(execute).not.toHaveBeenCalled();
  expect((await direct(args)).isError).toBe(true);
  await direct({ ...args, approval_token: await approve() });
  expect(execute).toHaveBeenCalledTimes(1);
});
