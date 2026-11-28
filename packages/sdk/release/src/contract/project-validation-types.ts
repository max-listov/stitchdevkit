import type { z } from 'zod';
import type { ReleaseProjectBaseSchema } from './project-schema.ts';

export type ReleaseProjectBase = z.output<typeof ReleaseProjectBaseSchema>;

/** Where a check reports what it refuses; the context Zod hands a refinement is one. */
export interface ProjectIssueSink {
  addIssue(issue: { code: 'custom'; path: PropertyKey[]; message: string }): void;
}
