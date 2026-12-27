import path from 'node:path';
import { z } from 'zod';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import type { ComponentReleasePlan } from '../plan/component-plan-contract.ts';
import { formatReleaseResult } from '../release/result.ts';
import type { MirrorOutcome, ReleaseCommandResult } from '../release/result-schema.ts';
import { boundedGh, type GhOutcome } from './github-client.ts';
import { ReleaseInvocationFailure } from './invocation-failure.ts';

/**
 * The GitHub reflection of a release that executes elsewhere.
 *
 * The mirror reports evidence; it never produces it. It consumes only records
 * the release has already written — the plan it announces with, the
 * receipt-backed terminal result it completes with — and posts them fail-open:
 * every call is bounded by a short timeout, never awaited inside the measured
 * release path, and a failed post becomes data in the result instead of a
 * failed release. Absence is permitted; falsehood is not — `completed` with
 * `success` exists only downstream of a parsed, receipt-backed result.
 */
/*
 * What `gh` returns is an external boundary: a zero exit code with an
 * unexpected body must become "no deployment", never a NaN threaded into a
 * later URL.
 */
const DeploymentResponseSchema = z.object({ id: z.number().int().positive() });
const WatcherRunListSchema = z.array(
  z.object({
    url: z.string(),
    displayTitle: z.string().optional(),
    createdAt: z.string().optional(),
  }),
);

export const NOT_LAUNCHED_GRACE_MS = 15_000;

interface ReleaseMirror {
  /** Fire the watcher dispatch and the deployment announcement. Never throws. */
  started(input: { sha: string; releaseName: string; plan: ComponentReleasePlan }): void;
  /** Post the terminal reflection from the receipt-backed result. Never throws. */
  finish(result: ReleaseCommandResult | null, failure?: unknown): Promise<MirrorOutcome>;
}

const INERT: ReleaseMirror = {
  started() {},
  async finish() {
    return {
      surface: 'github',
      invocationId: null,
      deploymentId: null,
      watcherRunUrl: null,
      posted: [],
      launchSignal: null,
      signalObservedAt: null,
      graceMs: null,
      graceExpiredAt: null,
      status: 'skipped',
      failure: null,
    };
  },
};

/**
 * Build the release's mirror handle, or an inert one when the project declares
 * no mirror or this invocation must not reflect (a dispatched run is already
 * its own GitHub surface; a node-local publication has no `gh`).
 */
export function createReleaseMirror(input: {
  config: ReleaseDeployConfig;
  active: boolean;
  gh?: string;
  invocationId?: string;
}): ReleaseMirror {
  const declaration = input.config.project.mirror;
  if (!declaration || !input.active) return INERT;
  /* Every mirrored release is correlated, so the identifier is never optional. */
  if (!input.invocationId) {
    throw new Error('A mirrored release requires invocationId');
  }
  const invocationId = input.invocationId ?? null;
  const gh = input.gh ?? 'gh';
  const cwd = input.config.projectRoot;
  const posted: MirrorOutcome['posted'] = [];
  const failures: string[] = [];
  let deploymentId: number | null = null;
  let dispatchedAt: Date | null = null;
  let announced = false;
  let inFlight: Promise<void> = Promise.resolve();

  const record = (step: MirrorOutcome['posted'][number], outcome: GhOutcome): void => {
    if (outcome.exitCode === 0) posted.push(step);
    else failures.push(`${step}: ${outcome.stderr || outcome.stdout || 'failed'}`);
  };

  return {
    started(release) {
      announced = true;
      dispatchedAt = new Date();
      /*
       * Fire-and-forget by construction: the promise floats and is only
       * awaited inside finish(), after the release finished measuring itself.
       */
      inFlight = (async () => {
        {
          const announce = await createDeployment({
            gh,
            cwd,
            repository: declaration.repository,
            environment: declaration.environment,
            sha: release.sha,
            releaseName: release.releaseName,
            invocationId: invocationId ?? '',
          });
          record('announced', announce);
          deploymentId = parseDeploymentId(announce);
          if (deploymentId !== null) {
            await postDeploymentStatus({
              gh,
              cwd,
              repository: declaration.repository,
              deploymentId,
              state: 'in_progress',
              description: `invocation ${invocationId}`,
            });
          }
        }
        const dispatch = await boundedGh({
          gh,
          cwd,
          args: [
            'workflow',
            'run',
            declaration.workflow,
            '--repo',
            declaration.repository,
            '-f',
            `sha=${release.sha}`,
            '-f',
            `releaseName=${release.releaseName}`,
            '-f',
            `runtimeRoot=${input.config.project.runtimeRoot}`,
            '-f',
            `dispatchedAt=${dispatchedAt?.toISOString()}`,
            '-f',
            `invocationId=${invocationId}`,
            '-f',
            `deploymentId=${deploymentId ?? 'unavailable'}`,
          ],
        });
        record('watcher-dispatched', dispatch);
      })().catch((error) => {
        failures.push(`mirror: ${error}`);
      });
    },

    async finish(result, failure) {
      await inFlight;
      const watcherRunUrl = dispatchedAt
        ? await resolveWatcherRunUrl({
            gh,
            cwd,
            repository: declaration.repository,
            workflow: declaration.workflow,
            dispatchedAt,
            invocationId,
          })
        : null;
      let launchSignal: MirrorOutcome['launchSignal'] = null;
      let signalObservedAt: string | null = null;
      if (
        result === null &&
        failure instanceof ReleaseInvocationFailure &&
        failure.launchState === 'launcher-not-invoked' &&
        deploymentId !== null
      ) {
        signalObservedAt = new Date().toISOString();
        const signal = await postDeploymentStatus({
          gh,
          cwd,
          repository: declaration.repository,
          deploymentId,
          state: 'failure',
          description: 'devkit:launcher-not-invoked',
          ...(watcherRunUrl ? { logUrl: watcherRunUrl } : {}),
        });
        record('launch-signaled', signal);
        if (signal.exitCode === 0) launchSignal = 'launcher-not-invoked';
      } else if (deploymentId !== null && result !== null) {
        /*
         * The terminal state comes exclusively from the receipt-backed parsed
         * result — never from a transport exit code. No result means the
         * release failed before evidence existed, which is a failure state.
         */
        const state =
          result?.status === 'succeeded' || result?.status === 'no-op'
            ? 'success'
            : 'failure';
        const description =
          result !== null
            ? (formatReleaseResult(result).split('\n')[0] ?? 'release completed').slice(
                0,
                140,
              )
            : `failed: ${failure instanceof Error ? failure.message : failure}`.slice(
                0,
                140,
              );
        const complete = await postDeploymentStatus({
          gh,
          cwd,
          repository: declaration.repository,
          deploymentId,
          state,
          description,
          ...(watcherRunUrl ? { logUrl: watcherRunUrl } : {}),
        });
        record('completed', complete);
      }
      /*
       * A release that never reached started() — a no-op plan, a failure
       * before the plan was sealed — posted nothing on purpose. Absence is
       * permitted; only attempted posts that did not land are failures.
       */
      const status: MirrorOutcome['status'] = !announced
        ? 'skipped'
        : posted.length === 0
          ? 'failed'
          : failures.length === 0
            ? 'posted'
            : 'partial';
      const outcome: MirrorOutcome = {
        surface: 'github',
        invocationId,
        deploymentId,
        watcherRunUrl,
        posted,
        launchSignal,
        signalObservedAt,
        graceMs: launchSignal ? NOT_LAUNCHED_GRACE_MS : null,
        /* Only the watcher can prove that grace actually elapsed. */
        graceExpiredAt: null,
        status,
        failure: failures.length > 0 ? failures.join('; ') : null,
      };
      if (outcome.failure) {
        console.error(`⚠ release mirror ${outcome.status}: ${outcome.failure}`);
      }
      return outcome;
    },
  };
}

/** One bounded lookup of the watcher run this release dispatched. Fail-open. */
async function resolveWatcherRunUrl(input: {
  gh: string;
  cwd: string;
  repository: string;
  workflow: string;
  dispatchedAt: Date;
  invocationId: string | null;
}): Promise<string | null> {
  const listing = await boundedGh({
    gh: input.gh,
    cwd: input.cwd,
    args: [
      'run',
      'list',
      '--repo',
      input.repository,
      '--workflow',
      path.basename(input.workflow),
      '--limit',
      '5',
      '--json',
      'url,displayTitle',
    ],
  });
  if (listing.exitCode !== 0) return null;
  const runs = WatcherRunListSchema.safeParse(parseJsonOrNull(listing.stdout));
  if (!runs.success) return null;
  const match = input.invocationId
    ? runs.data.find((run) => run.displayTitle?.includes(input.invocationId ?? ''))
    : runs.data.find(
        (run) =>
          run.createdAt !== undefined &&
          new Date(run.createdAt).getTime() >= input.dispatchedAt.getTime() - 10_000,
      );
  return match?.url ?? null;
}

function parseDeploymentId(outcome: GhOutcome): number | null {
  if (outcome.exitCode !== 0) return null;
  const parsed = DeploymentResponseSchema.safeParse(parseJsonOrNull(outcome.stdout));
  return parsed.success ? parsed.data.id : null;
}

function createDeployment(input: {
  gh: string;
  cwd: string;
  repository: string;
  environment: string;
  sha: string;
  releaseName: string;
  invocationId: string;
}): Promise<GhOutcome> {
  return boundedGh({
    gh: input.gh,
    cwd: input.cwd,
    args: ['api', `repos/${input.repository}/deployments`],
    body: JSON.stringify({
      ref: input.sha,
      environment: input.environment,
      auto_merge: false,
      required_contexts: [],
      description: input.releaseName.slice(0, 140),
      payload: {
        invocationId: input.invocationId,
        protocol: 'stitchdevkit-release-watch-v2',
      },
    }),
  });
}

function postDeploymentStatus(input: {
  gh: string;
  cwd: string;
  repository: string;
  deploymentId: number;
  state: 'in_progress' | 'success' | 'failure';
  description: string;
  logUrl?: string;
}): Promise<GhOutcome> {
  return boundedGh({
    gh: input.gh,
    cwd: input.cwd,
    args: ['api', `repos/${input.repository}/deployments/${input.deploymentId}/statuses`],
    body: JSON.stringify({
      state: input.state,
      description: input.description.slice(0, 140),
      ...(input.logUrl ? { log_url: input.logUrl } : {}),
    }),
  });
}
