import { z } from 'zod';

/** The project chooses what may become public; no source is selected implicitly. */
export const ReleasePublicSummarySourceSchema = z.enum(['commit-subject', 'none']);
