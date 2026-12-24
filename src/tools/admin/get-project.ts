import { projectIdSchema, resourceIdSchema } from '../_ids.js';
import { z } from 'zod';
import type { ReadToolDef } from '../_types.js';
import { adminGetProject } from '../../apis/admin.js';

const inputSchema = z.object({
  hub_id: resourceIdSchema
    .describe('Hub (Account) ID. Get from dm_list_hubs.'),
  project_id: projectIdSchema
    .describe('Project ID. Get from admin_list_projects or dm_list_projects.'),
});

export const adminGetProjectTool: ReadToolDef<typeof inputSchema> = {
  name: 'admin_get_project',
  title: 'Get Forma Project Details (Admin)',
  description:
    'Gets full details of a single project from the Account Admin API, ' +
    'including status, type, job number, address, and dates. ' +
    'Requires Account Admin role on the hub.',
  kind: 'read',
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  preferredAuth: '2lo',
  // Account Admin API: not bounded by the robot's project membership — kept out of the
  // self-host bundle (see `accountLevel` in _types.ts).
  accountLevel: true,
  scope: { kind: 'dm' },
  scopes: ['account:read'],
  inputSchema,

  getHubId: (i) => i.hub_id,
  getProjectId: (i) => i.project_id,

  execute: async (input, ctx) => {
    const project = await adminGetProject(ctx.auth, input.hub_id, input.project_id);

    const lines = [
      `Name:       ${project.name}`,
      `ID:         ${project.id}`,
      `Status:     ${project.status}`,
      ...(project.type ? [`Type:       ${project.type}`] : []),
      ...(project.jobNumber ? [`Job #:      ${project.jobNumber}`] : []),
      ...(project.startDate ? [`Start:      ${project.startDate}`] : []),
      ...(project.endDate ? [`End:        ${project.endDate}`] : []),
      ...(project.city || project.country
        ? [`Location:   ${[project.city, project.country].filter(Boolean).join(', ')}`]
        : []),
    ];

    return {
      content: [{ type: 'text', text: lines.join('\n') }],
      structuredContent: { project },
    };
  },
};
