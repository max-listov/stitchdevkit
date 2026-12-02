import { z } from 'zod';
import {
  parseWorkflowRunId,
  watchWorkflowRun,
} from '../../packages/sdk/release/src/transports/actions.ts';
import { inspectGateFreshness } from '../../packages/sdk/src/gate-freshness.ts';
import { type ReleaseContext, releaseAnswer } from './commands.ts';

/**
 * What proves a candidate fit to tag, and both halves are required.
 *
 * The node's full gate proves the exact tree, with the checks that cannot leave this machine. A
 * workflow run on a clean runner proves the exact commit where the node cannot: a checkout with
 * nothing else on the disk, the archive as a consumer gets it. They judge the same candidate and
 * run at the same time, so asking for both costs a release no time over the slower of the two.
 */
export const CI_WORKFLOW = 'ci.yml';

export type GateFreshnessReading = (
  root: string,
) => Promise<{ status: string; reason?: string }>;

export const receiptOfTree: GateFreshnessReading = async (root) =>
  /* A patch owes a selective gate and a minor version a whole one; the gate chose, either proves the tree. */
  await inspectGateFreshness({ root, requireFull: false });

const RunsSchema = z.array(
  z.looseObject({
    databaseId: z.number().int().positive(),
    status: z.string(),
    conclusion: z.string().nullable(),
  }),
);
export type CiRun = { id: number; status: string; conclusion: string | null };

/** The latest run of the clean-runner workflow for exactly this commit, or `null`. */
export async function ciRunOf(
  context: ReleaseContext,
  input: { repository: string; sha: string },
): Promise<CiRun | null> {
  const [run] = RunsSchema.parse(
    JSON.parse(
      await releaseAnswer(context, [
        'gh',
        'run',
        'list',
        '--repo',
        input.repository,
        '--workflow',
        CI_WORKFLOW,
        '--commit',
        input.sha,
        '--limit',
        '1',
        '--json',
        'databaseId,status,conclusion',
      ]),
    ),
  );
  return run === undefined
    ? null
    : { id: run.databaseId, status: run.status, conclusion: run.conclusion };
}

const settled = (run: CiRun) => run.status === 'completed';
const green = (run: CiRun) => settled(run) && run.conclusion === 'success';

/**
 * Start the clean-runner check of the candidate and do not wait for it: the node's gate runs
 * meanwhile. A run of this commit that is green or still going is kept; a red one is started
 * again, because a release run a second time is the operator saying the cause is gone.
 */
export async function startCleanRunnerCheck(
  context: ReleaseContext,
  input: { repository: string; ref: string; sha: string },
): Promise<void> {
  const existing = await ciRunOf(context, input);
  if (existing !== null && (green(existing) || !settled(existing))) {
    context.say(
      `✓ ci: run ${existing.id} of ${input.sha.slice(0, 12)} is ${green(existing) ? 'green' : 'in progress'}`,
    );
    return;
  }
  const dispatched = await releaseAnswer(context, [
    'gh',
    'workflow',
    'run',
    CI_WORKFLOW,
    '--repo',
    input.repository,
    '--ref',
    input.ref,
  ]);
  context.say(
    `→ ci: run ${parseWorkflowRunId(dispatched)} checks ${input.sha.slice(0, 12)} on a clean runner`,
  );
}

/** The clean-runner check of this commit, waited for to its end; anything but green refuses. */
export async function requireGreenCleanRunner(
  context: ReleaseContext,
  input: {
    repository: string;
    sha: string;
    watch?: (runId: number) => Promise<void>;
  },
): Promise<void> {
  const run = await ciRunOf(context, input);
  if (run === null)
    throw new Error(
      `release-ci-evidence-missing: no ${CI_WORKFLOW} run exists for ${input.sha.slice(0, 12)}; run the release again to start one`,
    );
  if (!settled(run))
    await (input.watch ?? ((runId) => watchWorkflowRun({ runId, cwd: context.root })))(
      run.id,
    );
  const after = settled(run) ? run : await ciRunOf(context, input);
  if (after === null || !green(after))
    throw new Error(
      `release-ci-red: ${CI_WORKFLOW} run ${run.id} of ${input.sha.slice(0, 12)} ended ${after?.conclusion ?? 'without a verdict'}; read it with gh run view ${run.id} --repo ${input.repository} --log-failed`,
    );
  context.say(`✓ ci: run ${run.id} proved ${input.sha.slice(0, 12)} on a clean runner`);
}

/** The node's gate receipt for the tree as it stands; anything but fresh refuses by name. */
export async function requireFreshGate(
  context: ReleaseContext,
  freshness: GateFreshnessReading = receiptOfTree,
): Promise<void> {
  const reading = await freshness(context.root);
  if (reading.status !== 'fresh')
    throw new Error(
      `release-gates-stale: the tree changed after its gates (${reading.reason ?? reading.status}); run the release again to gate it`,
    );
}
