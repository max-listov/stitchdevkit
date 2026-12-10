import type { z } from 'zod';
import type { RepositoryReleaseProjectBaseSchema } from './project-validation.ts';

/** What the project checks judge: the repository half, so none of them can read a node fact. */
export type ReleaseProjectBase = z.output<typeof RepositoryReleaseProjectBaseSchema>;

/** Where a check reports what it refuses; the context Zod hands a refinement is one. */
export interface ProjectIssueSink {
  addIssue(issue: { code: 'custom'; path: PropertyKey[]; message: string }): void;
}
