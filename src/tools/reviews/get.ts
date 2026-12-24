import { projectIdSchema, resourceIdSchema } from '../_ids.js';
import { z } from 'zod';
import type { ReadToolDef } from '../_types.js';
import { getReview } from '../../apis/reviews.js';

const inputSchema = z.object({
  project_id: projectIdSchema.describe('ACC project ID.'),
  review_id: resourceIdSchema.describe('Review ID from reviews_list.'),
});

export const getReviewTool: ReadToolDef<typeof inputSchema> = {
  name: 'reviews_get',
  title: 'Get Review Details',
  description:
    'Returns full details of a single ACC review: reviewers, description, status, and ' +
    'timestamps. Read-only. Review IDs come from reviews_list.',
  kind: 'read',
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  scopes: ['data:read'],
  requiredAuthModes: ['ssa', '3lo'],
  scope: { kind: 'dm' },
  inputSchema,
  getProjectId: (i) => i.project_id,

  execute: async (input, ctx) => {
    const review = await getReview(ctx.auth, input.project_id, input.review_id);

    const lines = [
      `Name:       ${review.name}`,
      `ID:         ${review.id}`,
      `Status:     ${review.status}`,
      ...(review.description ? [`Description: ${review.description}`] : []),
      ...(review.dueDate ? [`Due Date:   ${review.dueDate}`] : []),
      ...(review.reviewerIds?.length
        ? [`Reviewers:  ${review.reviewerIds.join(', ')}`]
        : []),
      ...(review.createdBy ? [`Created By: ${review.createdBy}`] : []),
      ...(review.createdAt ? [`Created:    ${review.createdAt}`] : []),
      ...(review.updatedAt ? [`Updated:    ${review.updatedAt}`] : []),
    ];

    return {
      content: [{ type: 'text', text: lines.join('\n') }],
      structuredContent: { review },
    };
  },
};
