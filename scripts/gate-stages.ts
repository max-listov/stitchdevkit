import type { HeldNodeRun } from 'stitchdevkit/release';
import { TEST_WORKERS_ENVIRONMENT, testWorkers } from './coverage-test-run.ts';
import type { GateSelection } from './gate-selection.ts';

/** Each stage runs its own package script inside the gate's one admission. */
export interface GateStage {
  name: string;
  argv: [string, ...string[]];
  wave: number;
  /** The stage installs or copies the SDK archive the run prepared, instead of packing its own. */
  usesPreparedSdk: boolean;
  requiresRoot?: boolean;
  /** A cap for this command only, within the worker count of the admitted run. */
  workers?: number;
  /** Share the preceding stage's workers, starting only when it has succeeded. */
  afterPrevious?: boolean;
}

const stage = (name: string, wave: number, usesPreparedSdk = false): GateStage => ({
  name,
  wave,
  argv: ['bun', 'run', name],
  usesPreparedSdk,
});

const PREPARATION: ReadonlyArray<GateStage> = [
  // Alone: it asks whether an install changes a tracked file, and nothing else may write then.
  stage('install:idempotent', 0),
  // The quick stages and the one the suite waits for, together: nothing here needs another.
  stage('quality:policy', 1),
  // The semantic rules DevKit gives every consumer, judged on DevKit's own source first.
  stage('quality:scan', 1),
  stage('docs:check', 1),
  stage('release:readiness', 1),
  // The registry's latest Biome against the one the presets are proved on.
  stage('biome:latest', 1),
  stage('prepare:sdk', 1),
  stage('check', 1),
  stage('lint', 1),
  // The traffic switch's Go module on the pinned toolchain: gofmt, vet and the race detector.
  stage('traffic-switch:check', 1),
];

// All four stages consume the same immutable archive in their own scratch directories.
const suite = stage('test', 2, true);
const conformance = stage('test:conformance', 3, true);
const installed = { ...stage('test:runtime-generations', 3, true), requiresRoot: true };
const native = { ...stage('test:native', 3, true), requiresRoot: true };
const verify = stage('verify:sdk', 4, true);

export const GATE_STAGES: ReadonlyArray<GateStage> = [
  ...PREPARATION,
  suite,
  conformance,
  installed,
  native,
  verify,
];

/**
 * A whole suite can occupy its workers for longer than the three other checks together.
 * Reserve one worker in six for those checks. Native jobs spend much of their time waiting
 * on the service manager. Starting them first keeps that wait off the suite's critical path.
 * The installed lane takes over the same workers. Conformance runs its proofs one by one and
 * follows the suite, not the installed lane: by measurement (2026-12-18, 12 workers) the suite
 * took 523–560 s on ten and native plus installed 548–590 s on two, so the longer lane is the
 * reserved one and a sequential stage belongs at the end of the shorter.
 * A selective suite can finish much sooner, and a small pool cannot spare two workers.
 * Keep the original waves for those runs and for an operator's explicit worker count.
 */
export function gateStagesFor(
  mode: GateSelection['mode'],
  held: HeldNodeRun | null,
  environment: Readonly<Record<string, string | undefined>>,
): ReadonlyArray<GateStage> {
  if (mode !== 'full' || !held || environment[TEST_WORKERS_ENVIRONMENT])
    return GATE_STAGES;
  const workers = testWorkers({}, held);
  const reserved = Math.floor(workers / 6);
  if (reserved < 2) return GATE_STAGES;
  return [
    ...PREPARATION,
    { ...suite, workers: workers - reserved },
    { ...conformance, wave: suite.wave, afterPrevious: true },
    { ...native, wave: suite.wave, workers: reserved },
    { ...installed, wave: suite.wave, workers: reserved, afterPrevious: true },
    { ...verify, wave: suite.wave + 1 },
  ];
}

/** The stages of each wave, in the order the waves run and the stages are declared. */
export function gateWaves(stages: ReadonlyArray<GateStage>): GateStage[][] {
  const waves = new Map<number, GateStage[]>();
  for (const entry of stages)
    waves.set(entry.wave, [...(waves.get(entry.wave) ?? []), entry]);
  return [...waves.entries()]
    .sort(([left], [right]) => left - right)
    .map(([, wave]) => wave);
}

/** A wave starts all its lanes together. Each lane runs its stages in declaration order. */
export function gateLanes(wave: ReadonlyArray<GateStage>): GateStage[][] {
  const lanes: GateStage[][] = [];
  for (const entry of wave) {
    if (!entry.afterPrevious) lanes.push([entry]);
    else {
      const current = lanes.at(-1);
      if (!current) throw new Error(`Missing predecessor for ${entry.name}`);
      current.push(entry);
    }
  }
  return lanes;
}
