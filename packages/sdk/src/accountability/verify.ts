import path from 'node:path';
import { z } from 'zod';
import { RELEASE_STATE_ROOT_ENV } from '../application-state-root.ts';
import { ambientEnvironmentWith } from '../command.ts';
import { devkitVersion } from '../devkit-version.ts';
import { readTextOrNull } from '../fs-presence.ts';
import {
  type GateAttestation,
  gateReuseRefusal,
  publishGateAttestation,
  readGateAttestation,
} from '../gate-attestation.ts';
import {
  captureGateFreshnessProof,
  type GateFreshnessProof,
  recordGateFreshnessProof,
} from '../gate-freshness.ts';
import { PassportRepositoryIdentitySchema } from '../passport-repository-identity.ts';
import { openRunProgress } from '../run-progress.ts';
import { acquireRunScratch } from '../run-scratch.ts';
import { runTerminalCommand } from '../terminal-command.ts';
import { gateSource } from './attestation-check.ts';
import { gateInputDigest } from './digests.ts';
import { VERIFY_ACTIVE_ENV, withGateLock } from './gate-lock.ts';
import { gateLockPath } from './gate-lock-paths.ts';
import { openGateRun } from './gate-witness.ts';
import { currentGateToolIdentity, excludedFromDigest, loadSelf } from './inspect.ts';
import { consumerShellCommand } from './support.ts';

const PassportProjectSchema = z.object({
  identity: PassportRepositoryIdentitySchema,
});

const PackageNameSchema = z.object({
  name: z.string().trim().min(1).max(200),
});

/**
 * Resolve the owning project key for a verified root from `.passport.json` (`identity.project`
 * or `identity.repositoryId`) or `package.json` (`name`). Returns `null` when neither declares an
 * owner so observers flag genuinely unowned runs rather than hiding them behind a fabricated name.
 */
async function resolveVerifyProject(root: string): Promise<string | null> {
  // tolerates: unreadable or absent .passport.json falls back to package.json without blocking verification.
  const passportText = await readTextOrNull(path.join(root, '.passport.json')).catch(
    () => null,
  );
  if (passportText !== null) {
    try {
      const parsed = PassportProjectSchema.safeParse(JSON.parse(passportText));
      if (parsed.success) {
        return parsed.data.identity.project ?? parsed.data.identity.repositoryId;
      }
    } catch {
      // tolerates: malformed .passport.json falls back to package.json without fabricating a project name.
    }
  }
  // tolerates: unreadable or absent package.json leaves project null without blocking verification.
  const packageText = await readTextOrNull(path.join(root, 'package.json')).catch(
    () => null,
  );
  if (packageText !== null) {
    try {
      const parsed = PackageNameSchema.safeParse(JSON.parse(packageText));
      if (parsed.success) return parsed.data.name;
    } catch {
      // tolerates: malformed package.json leaves project null rather than fabricating a project name.
    }
  }
  return null;
}

export type VerifySelfResult = {
  gates: 'executed' | 'reused';
  reason: string;
  gateDigest: string;
  dependencies: string[];
};

/**
 * Run this consumer's gate at most once and record the run on this machine.
 *
 * The record is the gate attestation, which is not in git. The receipt is not rewritten: what a
 * run proved is not a fact about the dependency, and writing it there put the receipt in a
 * fifth of the project's commits.
 *
 * A run that executes the gate also writes the local freshness receipt (`gate-status`) from the
 * tree it proved. A reused attestation writes none: its digest does not count the executable bit
 * the receipt does, so a tree it reuses for may be one no gate has seen.
 */
export async function verifySelf(input: {
  root: string;
  publicKeyPem?: string;
  /** The environment the gate commands start from; the process's own unless a caller names one. */
  environment?: Readonly<Record<string, string | undefined>>;
}): Promise<VerifySelfResult> {
  const environment = input.environment ?? Bun.env;
  const loaded = await loadSelf(
    input.root,
    input.publicKeyPem === undefined ? {} : { publicKeyPem: input.publicKeyPem },
  );
  if (loaded.releaseError) {
    throw new Error(`Installed release is not accepted: ${loaded.releaseError.message}`);
  }
  if (Bun.env[VERIFY_ACTIVE_ENV] === loaded.attestationPath) {
    throw new Error(
      'verifySelf cannot run from its own declared gate; remove verifySelf from gate.commands because the outer verification already executes that gate',
    );
  }
  const excludedPaths = excludedFromDigest(loaded);
  const toolIdentity = await currentGateToolIdentity(loaded);

  return withGateLock(
    {
      lockPath: gateLockPath(loaded.attestationPath),
      root: loaded.root,
      attestationPath: loaded.attestationPath,
    },
    async () => {
      const gateDigest = await gateInputDigest({
        root: loaded.root,
        excludedPaths,
        excludedPatterns: loaded.gate.impact.excludedPaths,
      });
      const stored = await readGateAttestation(loaded.attestationPath);
      const refusal = gateReuseRefusal({
        attestation: stored,
        gateDigest,
        commands: loaded.gate.commands,
        toolIdentity,
        devkitVersion: devkitVersion(),
      });

      let attestation: GateAttestation;
      let gates: VerifySelfResult['gates'];
      let reason: string;
      let proof: GateFreshnessProof | null = null;
      if (refusal === null && stored) {
        attestation = stored;
        gates = 'reused';
        reason = 'gate inputs, commands and runtime are unchanged';
      } else {
        const startedAt = new Date().toISOString();
        /* Where the gate starts, named in git's terms beside the digest that decides reuse. */
        const source = await gateSource({
          root: loaded.root,
          excludedPaths,
          excludedPatterns: loaded.gate.impact.excludedPaths,
        });
        /*
         * The run's own record, found by Quality from the root it stands in. Whatever the commands
         * are made of, a `devkit-quality check` that passes at this root appends its witness.
         */
        const run = await openGateRun({
          root: loaded.root,
          attestationPath: loaded.attestationPath,
        });
        /*
         * The gate's state goes to a root of the run's own, not into the tree the gate proves and
         * then ships: a test spool written beside the sources was refused by a release as state.
         */
        const ownScratch =
          environment[RELEASE_STATE_ROOT_ENV] === undefined
            ? await acquireRunScratch({ prefix: 'devkit-gate-state' })
            : null;
        const ownStateRoot = ownScratch?.root ?? null;
        const stepNames = loaded.gate.commands.map((command, index) =>
          command.length <= 200 ? command : `${command.slice(0, 188)}…[${index + 1}]`,
        );
        const progress = await openRunProgress({
          kind: 'verify',
          label: 'gate',
          project: await resolveVerifyProject(loaded.root),
          cwd: loaded.root,
          steps: stepNames.map((name, index) => ({
            name,
            wave: index + 1,
          })),
          environment,
        });
        let progressPassed = false;
        let failedCommand: string | null = null;
        try {
          for (const [index, check] of loaded.gate.commands.entries()) {
            const stepName = stepNames[index] ?? check;
            // The consumer's own gate keeps the terminal and this process group, so colour,
            // prompts and an interrupt reach it; no deadline applies, the consumer owns how
            // long its gate runs.
            await progress.startStep(stepName);
            let exitCode = 1;
            try {
              exitCode = await runTerminalCommand({
                argv: consumerShellCommand(check),
                cwd: loaded.root,
                environment: ambientEnvironmentWith({
                  [VERIFY_ACTIVE_ENV]: loaded.attestationPath,
                  [RELEASE_STATE_ROOT_ENV]:
                    ownStateRoot ?? environment[RELEASE_STATE_ROOT_ENV],
                  ...progress.childEnvironment(),
                }),
              });
            } catch (error) {
              failedCommand = stepName;
              await progress.finishStep(stepName, 'failed');
              throw error;
            }
            await progress.finishStep(stepName, exitCode === 0 ? 'passed' : 'failed');
            if (exitCode !== 0) {
              failedCommand = stepName;
              throw new Error(`Consumer check failed: ${check}`);
            }
          }
          // A command may check an isolated snapshot. Its successful exit cannot
          // prove bytes written concurrently, or even its own source rewrites.
          // Generated outputs belong in the declaration's impact exclusions;
          // changed inputs need a fresh complete gate before they can be reused.
          proof = await captureGateFreshnessProof({
            root: loaded.root,
            environment,
            excludedPaths,
            excludedPatterns: loaded.gate.impact.excludedPaths,
          });
          const finalDigest = await gateInputDigest({
            root: loaded.root,
            excludedPaths,
            excludedPatterns: loaded.gate.impact.excludedPaths,
          });
          if (finalDigest !== gateDigest) {
            throw new Error(
              'gate-source-changed-during-run: gate-impacting inputs changed while checks ran; no attestation was published. Run the complete gate again on stable source; declare only generated non-input outputs in impact.excludedPaths',
            );
          }
          attestation = await publishGateAttestation(loaded.attestationPath, {
            schemaVersion: 3,
            gateDigest,
            inputDigest: gateDigest,
            commands: [...loaded.gate.commands],
            toolIdentity,
            startedAt,
            finishedAt: new Date().toISOString(),
            results: loaded.gate.commands.map((check) => ({
              command: check,
              exitCode: 0,
            })),
            source,
            quality: await run.quality(),
          });
          progressPassed = true;
        } finally {
          await progress.finish(progressPassed ? 'passed' : 'failed', failedCommand);
          await run.close();
          await ownScratch?.release();
        }
        gates = 'executed';
        reason = refusal ?? 'no attestation recorded yet';
      }

      if (proof !== null) {
        const recorded = await recordGateFreshnessProof({
          root: loaded.root,
          proof,
          environment,
          now: new Date(attestation.finishedAt),
        });
        if (!recorded.written) console.error(recorded.line);
      }

      return {
        gates,
        reason,
        gateDigest: attestation.gateDigest,
        dependencies: loaded.dependencies.map((entry) => entry.name),
      };
    },
  );
}
