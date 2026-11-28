import {
  type ReleaseTransition,
  ReleaseTransitionSchema,
} from '../../src/release-transition.ts';
import type { ReleaseCardPresentation } from '../../src/release-transition-card/contract.ts';

export const cardPresentation: ReleaseCardPresentation = {
  project: 'Example worker',
  environment: 'production',
  timeZone: 'Asia/Novosibirsk',
  components: [{ id: 'worker', label: 'Worker', icon: '⚙️' }],
};

export function releaseTransition(
  overrides: Partial<ReleaseTransition> = {},
): ReleaseTransition {
  return ReleaseTransitionSchema.parse({
    schema: 'release-transition/v4',
    invocationId: 'invocation-1',
    command: 'deploy',
    outcome: 'verified',
    impact: 'new-version-serving',
    failedStage: null,
    summary: {
      status: 'available',
      text: 'Convert the complete track',
      source: { kind: 'commit-subject', sha: 'b'.repeat(40) },
    },
    serviceAvailability: {
      status: 'not-measured',
      interruptionMs: null,
      targetBindingStrategy: 'disruptive',
    },
    product: { before: '1.0.0', after: '1.1.0' },
    components: [
      {
        id: 'worker',
        switched: true,
        before: { sha: 'a'.repeat(40), version: '1.0.0' },
        after: { sha: 'b'.repeat(40), version: '1.1.0' },
      },
    ],
    stages: ['activated', 'verified'],
    at: '2026-11-13T06:00:00.000Z',
    ...overrides,
  });
}

/** A release that stopped before activation and left the predecessor serving. */
export function failedTransition(
  overrides: Partial<ReleaseTransition> = {},
): ReleaseTransition {
  const before = { sha: 'a'.repeat(40), version: '1.0.0' };
  return releaseTransition({
    outcome: 'failed',
    failedStage: 'candidate',
    impact: 'previous-version-serving',
    product: { before: '1.0.0', after: '1.0.0' },
    components: [{ id: 'worker', switched: false, before, after: before }],
    stages: ['failed'],
    ...overrides,
  });
}

export function measuredAvailability(
  ms: number,
): ReleaseTransition['serviceAvailability'] {
  return {
    status: 'measured',
    targetBindingStrategy: 'disruptive',
    interruptionMs: ms,
    resolution: { sampleIntervalMs: 100, slowestSampleMs: 20 },
    coverage: {
      startedAt: '2026-11-13T06:00:00.000Z',
      finishedAt: '2026-11-13T06:00:01.000Z',
    },
    sampleCount: 11,
    readySamples: ms === 0 ? 11 : 10,
    unreadySamples: ms === 0 ? 0 : 1,
    intervals:
      ms === 0
        ? []
        : [
            {
              startedAt: '2026-11-13T06:00:00.000Z',
              finishedAt: new Date(
                Date.parse('2026-11-13T06:00:00.000Z') + ms,
              ).toISOString(),
              durationMs: ms,
              reasons: ['internal-host.private/secret'],
              unreadySamples: 1,
            },
          ],
  };
}
