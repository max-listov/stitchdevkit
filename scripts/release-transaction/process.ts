import { takeNodeRunPlace } from '../../packages/sdk/release/src/node/run-place.ts';
import { GATE_RUNTIME_MAX_SECONDS } from '../gate-scope.ts';
import type { ReleaseTransactionOutcome } from './contract.ts';
import { runCanonicalRelease } from './engine.ts';
import {
  productionEnvironment,
  RELEASE_GATE_CPU_WEIGHT,
  type TransactionEnvironment,
} from './environment.ts';
import { runWithinReleaseLifetime } from './lifetime.ts';
import type { TransactionOptions } from './transaction-stages.ts';

/** What the process needs of the engine: one run in the environment it is handed. */
type ReleaseEngine = (
  profile: undefined,
  environment: TransactionEnvironment,
  options: TransactionOptions,
) => Promise<Pick<ReleaseTransactionOutcome, 'status'>>;

/** The exit status of each outcome: verified or gated is 0, missing identity 3, the rest 1. */
export function releaseExitStatus(status: ReleaseTransactionOutcome['status']): number {
  return status === 'release-verified' || status === 'gates-passed'
    ? 0
    : status === 'identity-incomplete'
      ? 3
      : 1;
}

/**
 * The canonical transaction as the `release:publish` process runs it: its host commands carry
 * the lifetime's signal, so an interrupted release stops its gates before its stands return.
 * `release` is the engine; a test supplies its own to watch what the process hands it.
 *
 * The release stands in the node's line first, like every heavy run, and holds the place to its
 * end. Only then is its environment made: the clock of its budget starts when it has the node,
 * and the stands it pauses are paused while it holds the node, never while another project's
 * release does. Its gates run in its scope and are told so, so they take no second place.
 */
export async function runReleaseTransactionProcess(input: {
  stopAfterGates: boolean;
  release?: ReleaseEngine;
  take?: typeof takeNodeRunPlace;
}): Promise<number> {
  const release = input.release ?? runCanonicalRelease;
  return runWithinReleaseLifetime(async (signal) => {
    const place = await (input.take ?? takeNodeRunPlace)({
      label: 'stitchdevkit-release',
      project: 'stitchdevkit',
      kind: 'release',
      runtimeMaxSeconds: GATE_RUNTIME_MAX_SECONDS,
      cpuWeight: RELEASE_GATE_CPU_WEIGHT,
      /* The transaction judges memory itself, pausing the stands the node names, once it holds the node. */
      headroom: 'caller',
      signal,
      report: (line) => console.error(line),
    });
    if (place.status === 'refused') {
      console.error(place.message);
      return 1;
    }
    try {
      const outcome = await release(
        undefined,
        productionEnvironment(signal, place.status === 'granted' ? place : undefined),
        {
          stopAfterGates: input.stopAfterGates,
        },
      );
      console.log(JSON.stringify(outcome, null, 2));
      return releaseExitStatus(outcome.status);
    } finally {
      if (place.status === 'granted') await place.release();
    }
  });
}
