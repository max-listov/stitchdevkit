import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  isUndeclaredSource,
  isUnder,
  type SourceDeclaration,
} from '../../quality/src/source-folders.ts';
import { sha256Hex } from '../canonical-json.ts';
import { readTextOrNull } from '../fs-presence.ts';
import type {
  GateAttestation,
  GateQuality,
  GateStepResult,
} from '../gate-attestation.ts';
import type { GateToolIdentity } from '../gate-tool-identity.ts';
import type { GateDeclarationSource } from './default-gate.ts';
import type { QualityWitnessRecord } from './gate-witness.ts';
import type { ConsumerGateStep } from './schemas.ts';
import { computeGateStepDigests, type GateStepDigestSnapshot } from './step-digests.ts';

const PassportScanRootsSchema = z.object({
  rules: z.object({
    scan: z.object({
      roots: z.array(z.string().min(1)).min(1),
      outside: z.array(z.object({ path: z.string().min(1) })).optional(),
    }),
  }),
});

interface StepReuseDecision {
  readonly step: ConsumerGateStep;
  readonly stepDigest: string;
  readonly status: 'execute' | 'reuse';
  readonly carriedQualityWitness: boolean;
}

export interface StepReusePlan {
  readonly decisions: readonly StepReuseDecision[];
  readonly carriedQuality: GateQuality | null;
}

function toolIdentityMatches(left: GateToolIdentity, right: GateToolIdentity): boolean {
  return (
    left.runtime === right.runtime &&
    left.version === right.version &&
    (left.runtimeProbe?.command ?? null) === (right.runtimeProbe?.command ?? null) &&
    (left.runtimeProbe?.output ?? null) === (right.runtimeProbe?.output ?? null)
  );
}

function normalizeScanRoot(raw: string): string {
  const posix = raw.replaceAll('\\', '/').replace(/^\.\//u, '').replace(/\/+$/u, '');
  return posix.length === 0 ? '.' : posix;
}

function parsePassportScan(passportText: string): SourceDeclaration | null {
  try {
    const parsed = PassportScanRootsSchema.safeParse(JSON.parse(passportText));
    if (!parsed.success) return null;
    const { roots, outside = [] } = parsed.data.rules.scan;
    return {
      roots: roots.map(normalizeScanRoot),
      outside: outside.map((entry) => normalizeScanRoot(entry.path)),
    };
  } catch {
    // tolerates: malformed .passport.json invalidates scoped QualityWitness reuse fail-closed.
    return null;
  }
}

function isQualityWatchedFile(file: string, scan: SourceDeclaration): boolean {
  if (file === 'biome.json' || file === 'biome.jsonc') return true;
  if (file === '.devkit/plugins' || file.startsWith('.devkit/plugins/')) return true;
  /* TypeScript in a folder nobody declared is what the check refuses, so it has to run. */
  return scan.roots.some((root) => isUnder(file, root)) || isUndeclaredSource(file, scan);
}

function literalGlobPrefix(pattern: string): string {
  const segments = pattern.split('/');
  const literal: string[] = [];
  for (const segment of segments) {
    if (segment === '' || /[*?[{!]/u.test(segment)) break;
    literal.push(segment);
  }
  return literal.join('/');
}

/** Fail-closed over-approximation: returns true whenever `pattern` could match any path in `target`. */
function patternOverlapsTarget(pattern: string, target: string): boolean {
  if (target === '.') return true;
  if (!pattern.includes('/')) {
    const firstTarget = target.split('/')[0] ?? target;
    const glob = new Bun.Glob(pattern);
    return glob.match(target) || glob.match(firstTarget);
  }
  const prefix = literalGlobPrefix(pattern);
  if (prefix === '') return true;
  return (
    prefix === target ||
    prefix.startsWith(`${target}/`) ||
    target.startsWith(`${prefix}/`)
  );
}

/** Strict fail-closed check: returns true only when a pattern unconditionally covers every path in `target`. */
function patternsCoverTarget(patterns: readonly string[], target: string): boolean {
  if (target === '.') return false;
  const isDirectoryTarget = target !== 'biome.json' && target !== 'biome.jsonc';
  for (const pattern of patterns) {
    if (!isDirectoryTarget) {
      if (new Bun.Glob(pattern).match(target)) return true;
      continue;
    }
    const normalized = pattern.replace(/\/+$/u, '');
    if (normalized === `${target}/**` || normalized === `${target}/**/*`) return true;
    const parts = target.split('/');
    for (let depth = 1; depth < parts.length; depth += 1) {
      const ancestor = parts.slice(0, depth).join('/');
      if (normalized === `${ancestor}/**` || normalized === `${ancestor}/**/*`) {
        return true;
      }
    }
  }
  return false;
}

function scopedWitnessInvalidatedByChanges(input: {
  readonly witnessStep: ConsumerGateStep;
  readonly sharedInputs: readonly string[];
  readonly nonReusableSteps: readonly ConsumerGateStep[];
  readonly filesByStep: ReadonlyMap<string, ReadonlySet<string>>;
  readonly scan: SourceDeclaration;
}): boolean {
  const witnessFiles = input.filesByStep.get(input.witnessStep.name) ?? new Set<string>();
  const witnessPatterns = [...(input.witnessStep.inputs ?? []), ...input.sharedInputs];
  const targets = [...input.scan.roots, 'biome.json', 'biome.jsonc', '.devkit/plugins'];
  for (const other of input.nonReusableSteps) {
    if (other.name === input.witnessStep.name || other.inputs === undefined) continue;
    const otherFiles = input.filesByStep.get(other.name);
    if (otherFiles !== undefined) {
      for (const file of otherFiles) {
        if (!witnessFiles.has(file) && isQualityWatchedFile(file, input.scan)) {
          return true;
        }
      }
    }
    for (const pattern of other.inputs) {
      for (const target of targets) {
        if (
          patternOverlapsTarget(pattern, target) &&
          !patternsCoverTarget(witnessPatterns, target)
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * Decide which steps of a `steps`-based gate declaration may be reused from a prior attestation
 * and whether a verified `QualityWitness` may be carried forward fail-closed.
 */
export async function planStepReuse(input: {
  readonly root: string;
  readonly steps: readonly ConsumerGateStep[];
  readonly sharedInputs?: readonly string[];
  readonly prior: GateAttestation | null;
  readonly stepDigests: GateStepDigestSnapshot;
  readonly toolIdentity: GateToolIdentity;
  readonly devkitVersion: string;
}): Promise<StepReusePlan> {
  const allExecute = (): StepReusePlan => ({
    decisions: input.steps.map((step) => ({
      step,
      stepDigest: input.stepDigests.digestsByName.get(step.name) ?? '',
      status: 'execute',
      carriedQualityWitness: false,
    })),
    carriedQuality: null,
  });

  const { prior } = input;
  if (
    prior === null ||
    input.devkitVersion === 'unknown' ||
    prior.inputDigest !== prior.gateDigest ||
    prior.stepResults === undefined ||
    !toolIdentityMatches(prior.toolIdentity, input.toolIdentity)
  ) {
    return allExecute();
  }

  const priorByName = new Map<string, GateStepResult>(
    prior.stepResults.map((entry) => [entry.name, entry]),
  );
  const reusable = new Map<string, GateStepResult>();
  for (const step of input.steps) {
    const priorStep = priorByName.get(step.name);
    const currentDigest = input.stepDigests.digestsByName.get(step.name);
    if (
      priorStep !== undefined &&
      currentDigest !== undefined &&
      priorStep.command === step.command &&
      priorStep.stepDigest === currentDigest &&
      priorStep.devkitVersion === input.devkitVersion
    ) {
      reusable.set(step.name, priorStep);
    }
  }

  const hasCandidateWitness = [...reusable.values()].some(
    (entry) => entry.qualityWitnessed,
  );
  if (hasCandidateWitness) {
    // tolerates: missing or unreadable .passport.json invalidates QualityWitness reuse fail-closed.
    const passportText = await readTextOrNull(
      path.join(input.root, '.passport.json'),
    ).catch(() => null);
    const realRoot = await realpath(input.root);
    const globalWitnessValid =
      prior.quality.witnessed &&
      input.devkitVersion !== 'unknown' &&
      prior.quality.version === input.devkitVersion &&
      prior.quality.cwd === realRoot &&
      passportText !== null &&
      sha256Hex(passportText) === prior.quality.passportDigest;

    if (!globalWitnessValid) {
      for (const [name, priorStep] of [...reusable.entries()])
        if (priorStep.qualityWitnessed) reusable.delete(name);
    } else {
      const scan = parsePassportScan(passportText);
      let changed = true;
      while (changed) {
        changed = false;
        const nonReusableSteps = input.steps.filter((step) => !reusable.has(step.name));
        for (const step of input.steps) {
          const priorStep = reusable.get(step.name);
          if (!priorStep?.qualityWitnessed || step.inputs === undefined) continue;
          const invalid =
            scan === null ||
            scopedWitnessInvalidatedByChanges({
              witnessStep: step,
              sharedInputs: input.sharedInputs ?? [],
              nonReusableSteps,
              filesByStep: input.stepDigests.filesByStep,
              scan,
            });
          if (invalid) {
            reusable.delete(step.name);
            changed = true;
          }
        }
      }
    }
  }

  const decisions: StepReuseDecision[] = input.steps.map((step) => {
    const priorStep = reusable.get(step.name);
    const stepDigest = input.stepDigests.digestsByName.get(step.name) ?? '';
    return {
      step,
      stepDigest,
      status: priorStep === undefined ? 'execute' : 'reuse',
      carriedQualityWitness: priorStep?.qualityWitnessed ?? false,
    };
  });
  const carriedQuality =
    prior.quality.witnessed && decisions.some((d) => d.carriedQualityWitness)
      ? prior.quality
      : null;
  return { decisions, carriedQuality };
}

/** Compute per-step digests and reuse decisions for a step-based consumer gate, or null for legacy commands. */
export async function resolveStepPlan(input: {
  readonly root: string;
  readonly steps: readonly ConsumerGateStep[] | undefined;
  readonly sharedInputs: readonly string[] | undefined;
  readonly excludedPaths: readonly string[];
  readonly excludedPatterns: readonly string[];
  readonly declarationSource?: GateDeclarationSource;
  readonly prior: GateAttestation | null;
  readonly toolIdentity: GateToolIdentity;
  readonly currentDevkitVersion: string;
}): Promise<{
  readonly stepDigests: GateStepDigestSnapshot;
  readonly reusePlan: StepReusePlan;
} | null> {
  if (input.steps === undefined) return null;
  const stepDigests = await computeGateStepDigests({
    root: input.root,
    steps: input.steps,
    ...(input.sharedInputs === undefined ? {} : { sharedInputs: input.sharedInputs }),
    excludedPaths: input.excludedPaths,
    excludedPatterns: input.excludedPatterns,
    ...(input.declarationSource === undefined
      ? {}
      : { declarationSource: input.declarationSource }),
  });
  const reusePlan = await planStepReuse({
    root: input.root,
    steps: input.steps,
    ...(input.sharedInputs === undefined ? {} : { sharedInputs: input.sharedInputs }),
    prior: input.prior,
    stepDigests,
    toolIdentity: input.toolIdentity,
    devkitVersion: input.currentDevkitVersion,
  });
  return { stepDigests, reusePlan };
}

/** Attribute newly recorded quality witnesses from one completed wave to their owning step names. */
export function attributeWaveWitnesses(input: {
  readonly addedRecords: readonly QualityWitnessRecord[];
  readonly executedStepNames: readonly string[];
  readonly tokenToStepName: ReadonlyMap<string, string>;
  readonly witnessedStepNames: Set<string>;
}): void {
  const executedNames = new Set(input.executedStepNames);
  for (const record of input.addedRecords) {
    if (record.stepToken !== undefined) {
      const owner = input.tokenToStepName.get(record.stepToken);
      if (owner !== undefined && executedNames.has(owner)) {
        input.witnessedStepNames.add(owner);
      }
    } else if (
      input.executedStepNames.length === 1 &&
      input.executedStepNames[0] !== undefined
    ) {
      input.witnessedStepNames.add(input.executedStepNames[0]);
    }
  }
}

/** Build the per-step attestation record after all executed waves succeed. */
export function buildGateStepResults(input: {
  readonly decisions: readonly StepReuseDecision[];
  readonly currentDevkitVersion: string;
  readonly witnessedStepNames: ReadonlySet<string>;
}): GateStepResult[] {
  return input.decisions.map((decision) => ({
    name: decision.step.name,
    command: decision.step.command,
    stepDigest: decision.stepDigest,
    devkitVersion: input.currentDevkitVersion,
    status: decision.status === 'reuse' ? 'reused' : 'executed',
    qualityWitnessed:
      decision.status === 'reuse'
        ? decision.carriedQualityWitness
        : input.witnessedStepNames.has(decision.step.name),
  }));
}
