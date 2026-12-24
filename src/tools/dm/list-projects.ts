import { resourceIdSchema } from '../_ids.js';
import { z } from 'zod';
import type { ReadToolDef } from '../_types.js';
import { listProjects } from '../../apis/data-management.js';
import { isProjectAllowed } from '../../safety/allowlist.js';

const inputSchema = z.object({
  hub_id: resourceIdSchema
    .describe('Hub ID from dm_list_hubs. Accepts with or without b. prefix.'),
});

export const listProjectsTool: ReadToolDef<typeof inputSchema> = {
  name: 'dm_list_projects',
  title: 'List Projects in Hub',
  description:
    'Lists the projects in a Forma hub via the Data Management API, returning project IDs ' +
    'and names; richer metadata (status, type, address) is available from ' +
    'admin_list_projects. These are Data Management project IDs (b.<guid>), accepted by ' +
    'dm_*, issues_*, reviews_*, mc_* and mp_diff_versions. The aecdm_* tools do NOT take ' +
    'them — AEC Data Model has its own project IDs, returned by aecdm_list_projects. When ' +
    'a project allow-list is configured, only allow-listed projects are returned.',
  kind: 'read',
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  preferredAuth: '2lo',
  scope: { kind: 'dm' },
  scopes: ['data:read'],
  inputSchema,

  getHubId: (i) => i.hub_id,

  execute: async (input, ctx) => {
    const projects = (await listProjects(ctx.auth, input.hub_id)).filter((p) =>
      isProjectAllowed(p.id),
    );

    if (projects.length === 0) {
      return {
        content: [{ type: 'text', text: 'No projects found in this hub.' }],
        structuredContent: { projects: [] },
      };
    }

    const lines = projects.map(
      (p) => `• ${p.name}  (ID: ${p.id})${p.status ? `  [${p.status}]` : ''}`,
    );

    return {
      content: [
        {
          type: 'text',
          text: `Found ${projects.length} project(s):\n\n${lines.join('\n')}`,
        },
      ],
      structuredContent: { projects },
    };
  },
};
