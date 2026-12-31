import { z } from 'zod';
import { UtcInstantSchema } from '../../../src/wire-primitives.ts';

/** How far a release has come, beside the stage it is in: whether its version is out, and where a part of it stopped. */
export const PublicationProgressSchema = z.object({
  /** When the stage that publishes ended, on every transition from then on. */
  publishedAt: UtcInstantSchema.optional(),
  /** The stage the release goes on with, on the last transition of a part that was asked to stop there. */
  pausedBefore: z.string().min(1).optional(),
});
export type PublicationProgress = z.infer<typeof PublicationProgressSchema>;

/**
 * How the conductor tells the progress to the `publication-observe` it starts: an environment variable for
 * the reason `DEVKIT_PUBLICATION_PUBLISHER` is one, an installed command older than the conductor.
 */
const PUBLICATION_PROGRESS_ENVIRONMENT = 'DEVKIT_PUBLICATION_PROGRESS';

/** The environment addition that tells the progress; empty when there is nothing to tell. */
export function publicationProgressEnvironment(
  progress: PublicationProgress,
): Record<string, string> {
  const { publishedAt, pausedBefore } = progress;
  return publishedAt === undefined && pausedBefore === undefined
    ? {}
    : {
        [PUBLICATION_PROGRESS_ENVIRONMENT]: JSON.stringify({ publishedAt, pausedBefore }),
      };
}

export function publicationProgressFromEnvironment(
  environment: Readonly<Record<string, string | undefined>>,
): PublicationProgress {
  const raw = environment[PUBLICATION_PROGRESS_ENVIRONMENT];
  return raw === undefined || raw === ''
    ? {}
    : PublicationProgressSchema.parse(JSON.parse(raw));
}
