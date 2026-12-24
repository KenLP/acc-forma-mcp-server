import { z } from 'zod';
import { isPathSegment } from '../utils/path-segment.js';

const guid = '[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}';
export const projectIdSchema = z
  .string()
  .regex(
    new RegExp('^(?:b\\.|urn:adsk\\.workspace:env\\.project:)?' + guid + '$'),
    'Expected a project GUID, b.GUID or workspace project URN',
  );
export const issueIdSchema = z
  .string()
  .regex(new RegExp('^' + guid + '$'), 'Expected an issue GUID');
export const resourceIdSchema = z.string().refine(isPathSegment, 'Invalid APS path segment');
export const dmUrnSchema = z
  .string()
  .regex(/^urn:[\w.-]+:.+$/)
  .refine(isPathSegment, 'Expected a Data Management URN');
