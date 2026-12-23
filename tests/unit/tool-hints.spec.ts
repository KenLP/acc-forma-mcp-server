import { it, expect, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildServer } from '../../src/server.js';
import { toolRegistry } from '../../src/tools/_registry.js';
import { setupToolRegistry } from '../../src/tools/_setup-registry.js';
import type { ToolContext } from '../../src/tools/_types.js';

vi.mock('../../src/config/env.js', () => ({ env: { FORMA_ALLOWED_HUBS: '*', FORMA_ALLOWED_PROJECTS: '*' } }));

it.each(['normal', 'setup'] as const)('publishes explicit annotations for every %s tool', async mode => {
  const server = buildServer({} as ToolContext, {mode});
  const client = new Client({name: 'hints', version: '1'});
  const [a,b] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(a);
    await client.connect(b);
    const { tools } = await client.listTools();
    const registry = mode === 'setup' ? setupToolRegistry : toolRegistry;
    expect(tools).toHaveLength(registry.length);
    for (const tool of registry) {
      // Computing a diff can start an APS job even though it leaves the model intact.
      const read = tool.kind === 'read' && tool.name !== 'mp_diff_versions';
      const expected = {
        readOnlyHint: read,
        destructiveHint: ['issues_update','webhooks_delete'].includes(tool.name),
        idempotentHint: read || tool.name === 'webhooks_delete',
        openWorldHint: !tool.name.startsWith('meta_'),
      };
      expect(tool.annotations, tool.name).toEqual(expected);
      expect(tools.find(t => t.name === tool.name)?.annotations, tool.name).toEqual(expected);
    }
  } finally {
    await client.close();
    await server.close();
  }
});
