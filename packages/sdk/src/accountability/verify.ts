import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import { RELEASE_STATE_ROOT_ENV } from '../application-state-root.ts';
import {
  BUN_INSPECTOR_STRIPPED_ENVIRONMENT,
  type CommandEnvironment,
  declaredEnvironment,
} from '../command.ts';
import { devkitVersion } from '../devkit-version.ts';
import { readTextOrNull } from '../fs-presence.ts';
import {
  type GateAttestation,
  type GateStepResult,
  publishGateAttestation,
} from '../gate-attestation.ts';
import {
  captureGateFreshnessProof,
  type GateFreshnessProof,
  recordGateFreshnessProof,
} from '../gate-freshness.ts';
import type { GateToolIdentity } from '../gate-tool-identity.ts';
import { PassportRepositoryIdentitySchema } from '../passport-repository-identity.ts';
import { openRunProgress } from '../run-progress.ts';
import { acquireRunScratch } from '../run-scratch.ts';
import { runTerminalCommand } from '../terminal-command.ts';
import {
  normalizeWaveSteps,
  runParallelWaves,
  type WaveStepSpec,
} from '../wave-runner.ts';
import { gateSource } from './attestation-check.ts';
import { ConsumerCheckFailure } from './consumer-check-failure.ts';
import { gateInputDigest } from './digests.ts';
import { VERIFY_ACTIVE_ENV, withGateLock } from './gate-lock.ts';
import { gateLockPath } from './gate-lock-paths.ts';
import {
  excludedFromDigest,
  type GateReuseDecision,
  gateReuseDecision,
} from './gate-reuse.ts';
import { GATE_STEP_TOKEN_ENV, openGateRun } from './gate-witness.ts';
import { type LoadedSelf, loadSelf } from './inspect.ts';
import {
  computeGateStepDigests,
  type GateStepDigestSnapshot,
  stepDigestsEqual,
} from './step-digests.ts';
import {
  attributeWaveWitnesses,
  buildGateStepResults,
  resolveStepPlan,
  type StepReusePlan,
} from './step-reuse.ts';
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

/** The consumer's gate declaration and installed release, refused before anything runs. */
async function loadVerifiable(input: {
  root: string;
  publicKeyPem?: string;
  environment?: Readonly<Record<string, string | undefined>>;
}): Promise<LoadedSelf> {
  const loaded = await loadSelf(
    input.root,
    input.publicKeyPem === undefined ? {} : { publicKeyPem: input.publicKeyPem },
  );
  if (loaded.releaseError) {
    throw new Error(`Installed release is not accepted: ${loaded.releaseError.message}`);
  }
  if ((input.environment ?? Bun.env)[VERIFY_ACTIVE_ENV] === loaded.attestationPath) {
    throw new Error(
      'verifySelf cannot run from its own declared gate; remove verifySelf from gate.commands because the outer verification already executes that gate',
    );
  }
  return loaded;
}

const REUSED_REASON = 'gate inputs, commands and runtime are unchanged';
const STEP_INPUTS_CHANGED_REASON = 'gate step inputs changed';

type ReusedGate = VerifySelfResult & { gates: 'reused' };

function reusedGate(loaded: LoadedSelf, attestation: GateAttestation): ReusedGate {
  return {
    gates: 'reused',
    reason: REUSED_REASON,
    gateDigest: attestation.gateDigest,
    dependencies: loaded.dependencies.map((entry) => entry.name),
  };
}

async function computeStepPlan(input: {
  readonly loaded: LoadedSelf;
  readonly excludedPaths: readonly string[];
  readonly decision: GateReuseDecision;
  readonly currentDevkitVersion: string;
}): Promise<{
  readonly stepDigests: GateStepDigestSnapshot;
  readonly reusePlan: StepReusePlan;
} | null> {
  return resolveStepPlan({
    root: input.loaded.root,
    steps: input.loaded.gate.steps,
    sharedInputs: input.loaded.gate.sharedInputs,
    excludedPaths: input.excludedPaths,
    excludedPatterns: input.loaded.gate.impact.excludedPaths,
    declarationSource: input.loaded.declarationSource,
    prior: input.decision.attestation,
    toolIdentity: input.decision.toolIdentity,
    currentDevkitVersion: input.currentDevkitVersion,
  });
}

/**
 * Whether a recorded run already stands for this tree, decided before anything waits for the node's
 * run place: reusing it is reading, not a heavy run. Nothing is written and no lock is taken; a run
 * that is needed is started through the place, and that run decides again under the gate lock.
 */
export async function reusedGateBeforePlace(input: {
  root: string;
  publicKeyPem?: string;
}): Promise<ReusedGate | { gates: 'needs-run'; reason: string }> {
  const loaded = await loadVerifiable(input);
  const decision = await gateReuseDecision(loaded);
  if (decision.refusal !== null) return { gates: 'needs-run', reason: decision.refusal };
  const stepState = await computeStepPlan({
    loaded,
    excludedPaths: excludedFromDigest(loaded),
    decision,
    currentDevkitVersion: devkitVersion(),
  });
  if (stepState?.reusePlan.decisions.some((entry) => entry.status !== 'reuse')) {
    return { gates: 'needs-run', reason: STEP_INPUTS_CHANGED_REASON };
  }
  return reusedGate(loaded, decision.attestation);
}

function buildStepEnvironment(input: {
  readonly overrideEnvironment?: Readonly<Record<string, string | undefined>>;
  readonly attestationPath: string;
  readonly releaseStateRoot: string | undefined;
  readonly progressEnv: Readonly<Record<string, string>>;
  readonly stepToken?: string;
}): CommandEnvironment {
  return declaredEnvironment({
    ...Bun.env,
    ...(input.overrideEnvironment ?? {}),
    ...BUN_INSPECTOR_STRIPPED_ENVIRONMENT,
    [VERIFY_ACTIVE_ENV]: input.attestationPath,
    [RELEASE_STATE_ROOT_ENV]: input.releaseStateRoot,
    ...input.progressEnv,
    ...(input.stepToken === undefined ? {} : { [GATE_STEP_TOKEN_ENV]: input.stepToken }),
  });
}

async function executeVerifyGate(input: {
  readonly loaded: LoadedSelf;
  readonly excludedPaths: string[];
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly overrideEnvironment?: Readonly<Record<string, string | undefined>>;
  readonly gateDigest: string;
  readonly toolIdentity: GateToolIdentity;
  readonly currentDevkitVersion: string;
  readonly stepState: {
    readonly stepDigests: GateStepDigestSnapshot;
    readonly reusePlan: StepReusePlan;
  } | null;
}): Promise<{
  readonly attestation: GateAttestation;
  readonly proof: GateFreshnessProof | null;
}> {
  const { loaded, excludedPaths, environment } = input;
  const startedAt = new Date().toISOString();
  const source = await gateSource({
    root: loaded.root,
    excludedPaths,
    excludedPatterns: loaded.gate.impact.excludedPaths,
  });
  const run = await openGateRun({
    root: loaded.root,
    attestationPath: loaded.attestationPath,
  });
  const ownScratch =
    environment[RELEASE_STATE_ROOT_ENV] === undefined
      ? await acquireRunScratch({ prefix: 'devkit-gate-state', handleSignals: false })
      : null;
  const releaseStateRoot = ownScratch?.root ?? environment[RELEASE_STATE_ROOT_ENV];

  const declaredSteps = loaded.gate.steps;
  const reuseByName = new Map(
    (input.stepState?.reusePlan.decisions ?? []).map((d) => [d.step.name, d]),
  );
  const plannedSteps =
    declaredSteps !== undefined
      ? normalizeWaveSteps(declaredSteps).map(({ step, wave }) => ({
          name: step.name,
          command: step.command,
          wave,
          skip: reuseByName.get(step.name)?.status === 'reuse',
          stepToken: randomUUID(),
        }))
      : loaded.gate.commands.map((command, index) => ({
          name:
            command.length <= 200 ? command : `${command.slice(0, 188)}…[${index + 1}]`,
          command,
          wave: index + 1,
          skip: false,
          stepToken: undefined,
        }));

  const progress = await openRunProgress({
    kind: 'verify',
    label: 'gate',
    project: await resolveVerifyProject(loaded.root),
    cwd: loaded.root,
    steps: plannedSteps.map(({ name, wave }) => ({ name, wave })),
    environment,
  });
  const progressEnv = progress.childEnvironment();
  const commandByName = new Map<string, string>();
  const tokenToStepName = new Map<string, string>();
  const waveSpecs: WaveStepSpec[] = plannedSteps.map((entry) => {
    commandByName.set(entry.name, entry.command);
    if (entry.stepToken !== undefined) tokenToStepName.set(entry.stepToken, entry.name);
    return {
      name: entry.name,
      argv: consumerShellCommand(entry.command),
      cwd: loaded.root,
      wave: entry.wave,
      skip: entry.skip,
      environment: buildStepEnvironment({
        ...(input.overrideEnvironment === undefined
          ? {}
          : { overrideEnvironment: input.overrideEnvironment }),
        attestationPath: loaded.attestationPath,
        releaseStateRoot,
        progressEnv,
        ...(entry.stepToken === undefined ? {} : { stepToken: entry.stepToken }),
      }),
    };
  });

  let progressPassed = false;
  let failedCommand: string | null = null;
  let priorWitnessCount = 0;
  const witnessedStepNames = new Set<string>();
  const activeSteps = new Set<string>();
  const runInput = {
    steps: waveSpecs,
    ...(loaded.gate.maxConcurrency === undefined
      ? {}
      : { maxConcurrency: loaded.gate.maxConcurrency }),
  };

  try {
    const waveResult = await runParallelWaves({
      ...runInput,
      runSingleStep: (step, sig) =>
        runTerminalCommand({
          argv: step.argv,
          ...(step.cwd === undefined ? {} : { cwd: step.cwd }),
          environment: step.environment,
          ...(sig === undefined ? {} : { signal: sig }),
        }),
      writeOutput: (_channel, text) => {
        process.stderr.write(text);
      },
      onStepStart: async (step) => {
        activeSteps.add(step.name);
        await progress.startStep(step.name);
      },
      onStepFinish: async (step, outcome) => {
        activeSteps.delete(step.name);
        await progress.finishStep(step.name, outcome);
      },
      onWaveComplete: async ({ executedSteps }) => {
        const records = await run.witnessRecords();
        const addedRecords = records.slice(priorWitnessCount);
        priorWitnessCount = records.length;
        if (declaredSteps === undefined || addedRecords.length === 0) return;
        attributeWaveWitnesses({
          addedRecords,
          executedStepNames: executedSteps.map((step) => step.name),
          tokenToStepName,
          witnessedStepNames,
        });
      },
    });
    if (!waveResult.ok) {
      failedCommand = waveResult.firstFailure.name;
      const firstCmd = commandByName.get(failedCommand) ?? failedCommand;
      if (declaredSteps === undefined)
        throw new ConsumerCheckFailure(
          failedCommand,
          `Consumer check failed: ${firstCmd}`,
        );
      const others = waveResult.failedSteps
        .slice(1)
        .map((failure) => failure.name)
        .join(', ');
      throw new ConsumerCheckFailure(
        failedCommand,
        others.length > 0
          ? `Consumer check failed: ${failedCommand} (${firstCmd}); also failed in wave: ${others}`
          : `Consumer check failed: ${failedCommand} (${firstCmd})`,
      );
    }

    const digestScope = {
      root: loaded.root,
      excludedPaths,
      excludedPatterns: loaded.gate.impact.excludedPaths,
    };
    const proof = await captureGateFreshnessProof({ ...digestScope, environment });
    const finalDigest = await gateInputDigest(digestScope);
    let stepDigestsStable = true;
    if (declaredSteps !== undefined && input.stepState !== null) {
      const finalStepDigests = await computeGateStepDigests({
        ...digestScope,
        steps: declaredSteps,
        ...(loaded.gate.sharedInputs === undefined
          ? {}
          : { sharedInputs: loaded.gate.sharedInputs }),
        declarationSource: loaded.declarationSource,
      });
      stepDigestsStable = stepDigestsEqual(
        input.stepState.stepDigests.digestsByName,
        finalStepDigests.digestsByName,
      );
    }
    if (finalDigest !== input.gateDigest || !stepDigestsStable) {
      throw new Error(
        'gate-source-changed-during-run: gate-impacting inputs changed while checks ran; no attestation was published. Run the complete gate again on stable source; declare only generated non-input outputs in impact.excludedPaths',
      );
    }

    const freshQuality = await run.quality();
    const quality = freshQuality.witnessed
      ? freshQuality
      : (input.stepState?.reusePlan.carriedQuality ?? freshQuality);
    const stepResults: GateStepResult[] | undefined =
      declaredSteps !== undefined && input.stepState !== null
        ? buildGateStepResults({
            decisions: input.stepState.reusePlan.decisions,
            currentDevkitVersion: input.currentDevkitVersion,
            witnessedStepNames,
          })
        : undefined;

    const attestation = await publishGateAttestation(loaded.attestationPath, {
      schemaVersion: 3,
      gateDigest: input.gateDigest,
      inputDigest: input.gateDigest,
      devkitVersion: input.currentDevkitVersion,
      commands: [...loaded.gate.commands],
      toolIdentity: input.toolIdentity,
      startedAt,
      finishedAt: new Date().toISOString(),
      results: loaded.gate.commands.map((check) => ({ command: check, exitCode: 0 })),
      ...(stepResults === undefined ? {} : { stepResults }),
      source,
      quality,
    });
    progressPassed = true;
    return { attestation, proof };
  } finally {
    const remaining = [...activeSteps];
    for (const stepName of remaining) await progress.finishStep(stepName, 'failed');
    if (failedCommand === null && remaining[0] !== undefined)
      failedCommand = remaining[0];
    await progress.finish(progressPassed ? 'passed' : 'failed', failedCommand);
    await run.close();
    await ownScratch?.release();
  }
}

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
  const loaded = await loadVerifiable(input);
  const excludedPaths = excludedFromDigest(loaded);
  const currentDevkitVersion = devkitVersion();

  return withGateLock(
    {
      lockPath: gateLockPath(loaded.attestationPath),
      root: loaded.root,
      attestationPath: loaded.attestationPath,
    },
    async () => {
      const decision = await gateReuseDecision(loaded);
      const stepState = await computeStepPlan({
        loaded,
        excludedPaths,
        decision,
        currentDevkitVersion,
      });
      const allStepsReused =
        stepState === null ||
        stepState.reusePlan.decisions.every((entry) => entry.status === 'reuse');
      if (decision.refusal === null && allStepsReused) {
        return reusedGate(loaded, decision.attestation);
      }
      const refusal = decision.refusal ?? STEP_INPUTS_CHANGED_REASON;

      const { attestation, proof } = await executeVerifyGate({
        loaded,
        excludedPaths,
        environment,
        ...(input.environment === undefined
          ? {}
          : { overrideEnvironment: input.environment }),
        gateDigest: decision.gateDigest,
        toolIdentity: decision.toolIdentity,
        currentDevkitVersion,
        stepState,
      });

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
        gates: 'executed',
        reason: refusal,
        gateDigest: attestation.gateDigest,
        dependencies: loaded.dependencies.map((entry) => entry.name),
      };
    },
  );
}
