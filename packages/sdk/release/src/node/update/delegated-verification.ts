import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { commandText, runFiniteCommand } from '../../../../src/command.ts';
import { overranCommandBound } from '../../../../src/command-error.ts';
import { parseJsonOrNull } from '../../../../src/json-text.ts';
import type { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import {
  NodeUpdateAuthoritySchema,
  type NodeUpdateProof,
  NodeUpdateProofSchema,
} from './contract.ts';
import { NodeUpdateRefusal } from './refusal.ts';
import {
  CandidateStepTimedOut,
  commandEndQualifier,
  NODE_UPDATE_SELF_VERIFICATION_BUDGET_MS,
  nodeUpdateChildEnvironment,
  planeMismatchQualifier,
} from './verification.ts';

/**
 * Forward-compatible projection of the newly installed `devkit status --json` proof.
 *
 * A newer generation may introduce a newer `host-apps-snapshot/v(N+1)` schema or additive status
 * and proof fields that the older updater process's in-RAM schemas reject. Delegating post-install
 * self-verification to the newly installed `devkit` executable lets the target generation validate
 * its own snapshot and resident socket while still returning a typed `NodeUpdateProof` to the
 * updater that installed it.
 */
const DelegatedNodeProofSchema = z.looseObject({
  version: NodeUpdateProofSchema.shape.version,
  planeVersion: NodeUpdateProofSchema.shape.planeVersion,
  resident: NodeUpdateProofSchema.shape.resident,
  available: NodeUpdateAuthoritySchema.loose().nullable().optional(),
  inventory: z.looseObject({
    outcome: NodeUpdateProofSchema.shape.inventory.shape.outcome,
    errors: NodeUpdateProofSchema.shape.inventory.shape.errors,
  }),
});

const DelegatedNodeStatusSchema = z.looseObject({
  binaryVersion: z.string().min(1),
  installedVersion: z.string().nullable(),
  selfVerification: z.enum(['verified', 'failed', 'not-installed']),
  selfVerificationFailure: z.string().optional(),
  proof: DelegatedNodeProofSchema.nullable(),
});

/**
 * Verify a newly installed generation by delegating self-verification to that generation's own
 * installed `devkit` executable (`<binRoot>/devkit status --json`).
 */
export async function verifyInstalledNodeSurfaceViaTarget(input: {
  paths: ReturnType<typeof hostAppsPlatformPaths>;
  targetRoot: string;
  homeDirectory?: string;
  version: string;
  signal?: AbortSignal;
  /** Runs the delegated status command; the bounded runner of this package by default. */
  run?: typeof runFiniteCommand;
}): Promise<NodeUpdateProof> {
  const run = input.run ?? runFiniteCommand;
  const devkitExecutable =
    input.paths.nodeReleaseExecutables.devkit ?? path.join(input.paths.binRoot, 'devkit');
  try {
    await realpath(devkitExecutable);
  } catch (cause) {
    throw new NodeUpdateRefusal('candidate-export-mismatch', {
      qualifier: 'devkit-missing',
      cause,
    });
  }
  const env = nodeUpdateChildEnvironment(input);
  let outcome: Awaited<ReturnType<typeof runFiniteCommand>>;
  try {
    outcome = await run({
      argv: [devkitExecutable, 'status', '--json'],
      environment: { declared: env },
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 4 * 1024 * 1024 } },
      timeoutMs: NODE_UPDATE_SELF_VERIFICATION_BUDGET_MS,
      ...(input.signal ? { signal: input.signal } : {}),
    });
  } catch (error) {
    if (!overranCommandBound(error, 'timeout')) throw error;
    const cause = new CandidateStepTimedOut(
      'self-verification',
      [path.basename(devkitExecutable), 'status', '--json'],
      NODE_UPDATE_SELF_VERIFICATION_BUDGET_MS,
    );
    throw new NodeUpdateRefusal('candidate-self-verification-failed', {
      qualifier: cause.code,
      cause,
    });
  }
  const stdout = commandText(outcome, 'stdout', { trim: true });
  const stderr = commandText(outcome, 'stderr', { trim: true });
  const parsed = DelegatedNodeStatusSchema.safeParse(parseJsonOrNull(stdout));
  if (!parsed.success) {
    throw new NodeUpdateRefusal('candidate-self-verification-failed', {
      qualifier:
        outcome.exitCode !== 0 ? commandEndQualifier(outcome) : 'invalid-status-output',
      cause: new Error(
        outcome.exitCode !== 0
          ? `delegated devkit status --json ended with ${commandEndQualifier(outcome)}: ${stderr || stdout}`
          : `delegated devkit status --json returned unreadable payload: ${parsed.error.message}`,
      ),
    });
  }
  const observed = parsed.data;
  if (
    observed.binaryVersion !== input.version ||
    observed.installedVersion !== input.version
  ) {
    throw new NodeUpdateRefusal('candidate-version-mismatch', {
      cause: new Error(
        `delegated devkit status reported binaryVersion=${observed.binaryVersion} installedVersion=${observed.installedVersion ?? 'null'} (expected ${input.version})`,
      ),
    });
  }
  if (observed.selfVerification !== 'verified' || observed.proof === null) {
    throw new NodeUpdateRefusal('candidate-self-verification-failed', {
      cause: new Error(
        observed.selfVerificationFailure ??
          `delegated self-verification reported ${observed.selfVerification}`,
      ),
    });
  }
  if (outcome.exitCode !== 0) {
    throw new NodeUpdateRefusal('candidate-self-verification-failed', {
      qualifier: commandEndQualifier(outcome),
      cause: new Error(
        `delegated devkit status --json exited ${commandEndQualifier(outcome)}: ${stderr || stdout}`,
      ),
    });
  }
  if (
    observed.proof.version !== input.version ||
    observed.proof.planeVersion !== input.version
  ) {
    throw new NodeUpdateRefusal('candidate-plane-mismatch', {
      qualifier: planeMismatchQualifier({
        plane: observed.proof.planeVersion,
        freshness: observed.proof.version,
      }),
    });
  }
  return NodeUpdateProofSchema.parse({
    version: observed.proof.version,
    planeVersion: observed.proof.planeVersion,
    resident: observed.proof.resident,
    ...(observed.proof.available === undefined
      ? {}
      : {
          available:
            observed.proof.available === null
              ? null
              : {
                  version: observed.proof.available.version,
                  revision: observed.proof.available.revision,
                  releaseDigest: observed.proof.available.releaseDigest,
                },
        }),
    inventory: {
      outcome: observed.proof.inventory.outcome,
      errors: observed.proof.inventory.errors,
    },
  });
}
