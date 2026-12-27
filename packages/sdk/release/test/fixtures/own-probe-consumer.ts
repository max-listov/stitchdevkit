import { z } from 'zod';
import type { ReleaseProbe } from '../../src/contract/adapters.ts';
import { readProbeJson } from '../../src/probes/http-response.ts';
import {
  ReleaseProbeFailure,
  type ReleaseProbeFailureKind,
  semanticProbeFailure,
  transientReadinessFailure,
  transientTransportFailure,
} from '../../src/release/probe-failure.ts';

/*
 * A project's own probe, as a project writes it: one read per engine attempt through the public
 * export, then checks no declarative probe can express — several fields of the same answer judged
 * against each other. Everything it imports is public, so the file is the same in a project that
 * installed the package.
 */
const count = z.number().int().nonnegative();
const ReadinessSchema = z.object({
  status: z.literal('ready'),
  receivers: z.object({ total: count, started: count, failed: count }),
});

/** The kind the project reads off a failure in its own tests, or `null` for any other thrown value. */
export function ownFailureKind(error: unknown): ReleaseProbeFailureKind | null {
  return error instanceof ReleaseProbeFailure ? error.kind : null;
}

/**
 * A probe of something that is not an HTTP answer: it names each kind of failure itself. The
 * dependency is not there on the first attempt and not ready on the second.
 */
export function createOwnDependencyProbe(): ReleaseProbe {
  const id = 'own-dependency';
  let attempt = 0;
  return {
    id,
    phase: 'post-activation',
    retry: { maxAttempts: 3, backoffMs: [0, 0], budgetMs: 10_000 },
    async verify() {
      attempt += 1;
      if (attempt === 1) {
        throw transientTransportFailure({
          message: `${id} is unreachable`,
          cause: new Error('connection refused'),
        });
      }
      if (attempt === 2) {
        throw transientReadinessFailure({
          message: `${id} is still starting`,
          responseStatus: 503,
          retryAfterMs: 0,
        });
      }
      return undefined;
    },
  };
}

export function createOwnReadinessProbe(url: string): ReleaseProbe {
  const id = 'own-readiness';
  return {
    id,
    phase: 'post-activation',
    retry: { maxAttempts: 3, backoffMs: [0, 0], budgetMs: 10_000 },
    async verify() {
      const { json, responseStatus } = await readProbeJson({
        id,
        url,
        expectedStatus: 200,
        temporaryStatuses: [503],
      });
      const answer = ReadinessSchema.safeParse(json);
      if (!answer.success) {
        throw semanticProbeFailure({
          message: `${id} answer has the wrong shape`,
          responseStatus,
          cause: answer.error,
        });
      }
      const { total, started, failed } = answer.data.receivers;
      if (started + failed !== total) {
        throw semanticProbeFailure({
          message: `${id} receiver counts disagree`,
          responseStatus,
        });
      }
      return { responseStatus };
    },
  };
}
