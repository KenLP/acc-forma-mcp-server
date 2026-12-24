import { resourceIdSchema } from '../_ids.js';
import { z } from 'zod';
import type { ReadToolDef } from '../_types.js';
import { adminListUsers, ADMIN_USERS_MAX_LIMIT } from '../../apis/admin.js';

const inputSchema = z.object({
  hub_id: resourceIdSchema
    .describe('Hub (Account) ID. Get from dm_list_hubs.'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(ADMIN_USERS_MAX_LIMIT)
    .default(50)
    .describe('Max results per page (the API accepts at most 100).'),
  offset: z.number().int().min(0).default(0).describe('Pagination offset.'),
});

export const adminListUsersTool: ReadToolDef<typeof inputSchema> = {
  name: 'admin_list_users',
  title: 'List Forma Account Users',
  description:
    'Lists the members of a Forma hub (Account), returning each one\'s Autodesk user ID, ' +
    'name, role, and account profile fields. Covers the account-level directory only — the ' +
    'Account Admin API has no project-level roster endpoint. The user IDs are the values ' +
    'the assigned_to field of issues_create and the reviewer_ids field of reviews_create ' +
    'accept. Requires the service account to hold the Account Admin role.',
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

  execute: async (input, ctx) => {
    const { results, pagination } = await adminListUsers(ctx.auth, input.hub_id, {
      limit: input.limit,
      offset: input.offset,
    });

    if (results.length === 0) {
      return {
        content: [{ type: 'text', text: 'No users found for this hub.' }],
        structuredContent: { users: [], pagination },
      };
    }

    const lines = results.map(
      (u) =>
        `• ${u.name}  <${u.email}>  (Autodesk ID: ${u.autodeskId ?? 'none'}, status: ${u.status})` +
        (u.roleName ? `  [${u.roleName}]` : '') +
        (u.companyName ? `  ${u.companyName}` : ''),
    );
    const more = pagination.hasMore
      ? `More may follow at offset ${String(pagination.nextOffset)}; the API reports no total.`
      : 'This is the last page.';

    return {
      content: [
        {
          type: 'text',
          text:
            `${results.length} user(s) from offset ${pagination.offset}. ${more}\n\n` +
            lines.join('\n'),
        },
      ],
      structuredContent: { users: results, pagination },
    };
  },
};
