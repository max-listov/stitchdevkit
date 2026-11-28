import { RELEASE_CALLERS_ENV } from './release-transaction/lifetime.ts';

/**
 * One DevKit release as one command, over the steps an operator used to run by hand.
 *
 * A verified release is not finished until it is pushed, replicated, installed
 * for the owner and mirrored, and every one of those was a separate command
 * someone had to remember in order. Each stage here is the same command with
 * the same guards; this only fixes their order and stops at the first one that
 * fails, naming it — except the push of a published version, which still runs.
 * The mirror is a witness rather than authority, so its failure is reported
 * without undoing a verified release.
 */
export type ReleaseStage = {
  name: string;
  command: readonly string[];
  /** A witness: its failure is reported, and the release still stands. */
  optional?: boolean;
  /**
   * Runs once the named stage passed, even when a later stage failed: pushing the verified
   * commit and tag is durability, and a replica that refused delivery must not leave the
   * published version on this machine alone.
   */
  runsOncePassed?: string;
};

export type ReleaseStageOutcome = {
  name: string;
  status: 'passed' | 'failed' | 'skipped';
  exitCode: number | null;
  durationMs: number;
};

export type ReleaseCommandOutcome = {
  status: 'released' | 'gated' | 'failed';
  failedStage: string | null;
  stages: ReleaseStageOutcome[];
};

/**
 * `gatesOnly` is the first half of a release split in two: the seal and the gates, ending
 * at the transaction's `gates-passed`. The same command without it seals the same candidate
 * again (a no-op), resumes at the tag and does everything after the gates.
 *
 * `adopt` releases a candidate gated from the uncommitted tree (`scripts/release-candidate.ts`):
 * its first stage moves the branch to that commit, so the commit sealed is the one gated.
 */
export function releaseStages(input: {
  version: string;
  candidateSha: string;
  branch: string;
  gatesOnly?: boolean;
  adopt?: boolean;
}): ReleaseStage[] {
  const privileged = (...command: string[]) => [
    'sudo',
    '-n',
    `--preserve-env=${RELEASE_CALLERS_ENV}`,
    ...command,
  ];
  if (input.gatesOnly)
    return [
      {
        name: 'seal',
        command: privileged(
          'bun',
          'scripts/release-seal.ts',
          input.candidateSha,
          input.version,
        ),
      },
      {
        name: 'gates',
        command: privileged('bun', 'run', 'release:publish', 'gates-only'),
      },
    ];
  return [
    ...(input.adopt
      ? [
          {
            name: 'adopt',
            command: ['bun', 'scripts/release-candidate.ts', 'adopt', input.candidateSha],
          },
        ]
      : []),
    {
      name: 'seal',
      command: privileged(
        'bun',
        'scripts/release-seal.ts',
        input.candidateSha,
        input.version,
      ),
    },
    { name: 'publish', command: privileged('bun', 'run', 'release:publish') },
    /* The owner freezes what replicas may install; the carrier then only reads it. */
    { name: 'approve', command: privileged('bun', 'scripts/release-owner-approval.ts') },
    {
      name: 'replicate',
      command: privileged('bun', 'run', 'release:replicate', '--owner-frozen'),
    },
    { name: 'owner-install', command: privileged('bun', 'run', 'release:owner-install') },
    // Signed-origin delivery does not wait for the source mirror's availability.
    {
      name: 'push-branch',
      command: ['git', 'push', 'origin', input.branch],
      runsOncePassed: 'publish',
    },
    {
      name: 'push-tag',
      command: ['git', 'push', 'origin', `v${input.version}`],
      runsOncePassed: 'publish',
    },
    {
      name: 'mirror',
      command: privileged('bun', 'run', 'release:mirror'),
      optional: true,
    },
    /* Before `status` reads the disk: a finished release returns its own clone and gate home. */
    {
      name: 'reclaim',
      command: privileged('bun', 'scripts/release-reclaim.ts'),
      optional: true,
    },
    { name: 'status', command: ['bun', 'run', 'status'] },
  ];
}

export async function runReleaseStages(
  stages: readonly ReleaseStage[],
  run: (command: readonly string[]) => Promise<number>,
  now: () => number = Date.now,
  completed: 'released' | 'gated' = 'released',
): Promise<ReleaseCommandOutcome> {
  const outcomes: ReleaseStageOutcome[] = [];
  let failedStage: string | null = null;
  for (const stage of stages) {
    const durable =
      stage.runsOncePassed !== undefined &&
      outcomes.some(
        (one) => one.name === stage.runsOncePassed && one.status === 'passed',
      );
    if (failedStage !== null && !durable) {
      outcomes.push({
        name: stage.name,
        status: 'skipped',
        exitCode: null,
        durationMs: 0,
      });
      continue;
    }
    const startedAt = now();
    const exitCode = await run(stage.command);
    outcomes.push({
      name: stage.name,
      status: exitCode === 0 ? 'passed' : 'failed',
      exitCode,
      durationMs: now() - startedAt,
    });
    if (exitCode !== 0 && !stage.optional && failedStage === null)
      failedStage = stage.name;
  }
  return {
    status: failedStage === null ? completed : 'failed',
    failedStage,
    stages: outcomes,
  };
}
