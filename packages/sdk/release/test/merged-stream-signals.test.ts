import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { createPm2Supervisor } from '../src/adapters/pm2.ts';
import { createSystemdSupervisor } from '../src/adapters/systemd.ts';
import { defineReleaseProject } from '../src/contract/project.ts';
import { mergedStandardErrorProcesses } from '../src/contract/project-schema.ts';
import type { ProductionRuntimeManifestDeclaration } from '../src/contract/runtime-manifest.ts';
import type { SystemdManagedPolicy } from '../src/contract/systemd-policy.ts';
import {
  assertNoNewRuntimeErrors,
  captureLogOffsets,
} from '../src/engine/stages/logs.ts';
import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots();

const productionPolicy: ProductionRuntimeManifestDeclaration['policy'] = {
  mode: 'production',
  dev: false,
  watch: false,
  hmr: false,
  build: false,
  typecheck: false,
};

const managedPolicy: SystemdManagedPolicy = {
  memoryHigh: 'memory-max',
  memorySwap: 'disabled',
  tasksMax: 128,
  oomPolicy: 'stop',
  killMode: 'control-group',
  restart: { condition: 'on-failure', delayMs: 5_000 },
  startLimit: { intervalMs: 10_000, burst: 5 },
};

const probeUrl = ['http', '://', ['127', '0', '0', '1'].join('.'), ':3000/health'].join(
  '',
);

function managedProject(
  fixture: Awaited<ReturnType<typeof createReleaseFixture>>,
  signals: { errorLog?: string[]; combinedLog?: string[] },
) {
  return defineReleaseProject({
    ...fixture.project,
    runtimeErrorSignals: {
      errorLog: signals.errorLog ?? [],
      combinedLog: signals.combinedLog ?? [],
    },
    processSupervisor: createSystemdSupervisor({
      processes: {
        'fixture-api': {
          unit: 'fixture-api.service',
          boot: {
            launcher: '/opt/fixture/bin/bun',
            user: 'fixture',
            group: 'fixture',
            policy: managedPolicy,
            probe: { url: probeUrl, timeoutMs: 1_000 },
          },
        },
      },
    }),
    observation: { enabled: true, deploymentId: 'primary', environment: 'production' },
    probes: [{ id: 'health', phase: 'post-activation', async verify() {} }],
    runtimeManifest: {
      policy: productionPolicy,
      targets: [
        {
          kind: 'systemd',
          id: 'api',
          unit: 'fixture-api.service',
          lifecycle: 'continuous',
          criticality: 'critical',
          probes: ['health'],
          resourceBudget: { memoryMb: 512, cpuPercent: 80 },
          operator: { app: 'fixture', process: 'api' },
        },
      ],
    },
  });
}

/**
 * A pattern written for stderr must not quietly start reading stdout.
 *
 * A revision-bound unit sends both streams to one file, so `logs.error` is a
 * path nothing writes. Two answers were tried and both fail in the same silent
 * way: evaluating the patterns against a file that does not exist makes a
 * consumer's declared signals stop matching without a word, and evaluating them
 * against the merged stream widens them to every ordinary line the application
 * writes. The second was shipped, and `\bError\b` — written when stderr carried
 * only failures — matched the field name `"errorName":"Error"` inside a handled
 * warning and rolled back a release whose process had already booted and was
 * serving.
 */
describe('error-log patterns are refused where the streams are merged', () => {
  test('a merged process is refused with the field to move the patterns to', async () => {
    const fixture = await createReleaseFixture();

    expect(() => managedProject(fixture, { errorLog: ['\\bError\\b'] })).toThrow(
      'runtime-error-signals-read-a-merged-stream: fixture-api',
    );
    expect(() => managedProject(fixture, { errorLog: ['\\bError\\b'] })).toThrow(
      'runtimeErrorSignals.combinedLog',
    );
  });

  test('the same patterns in combinedLog are accepted', async () => {
    const fixture = await createReleaseFixture();

    const project = managedProject(fixture, { combinedLog: ['\\bReferenceError\\b'] });

    expect(project.runtimeErrorSignals.combinedLog).toEqual(['\\bReferenceError\\b']);
    expect(mergedStandardErrorProcesses(project)).toEqual(['fixture-api']);
  });

  /* A supervisor that keeps the streams apart keeps the field that names them. */
  test('a process whose streams stay apart is untouched', async () => {
    const fixture = await createReleaseFixture();

    const project = defineReleaseProject({
      ...fixture.project,
      processSupervisor: createPm2Supervisor({}),
      runtimeErrorSignals: { errorLog: ['\\bReferenceError\\b'], combinedLog: [] },
    });

    expect(mergedStandardErrorProcesses(project)).toEqual([]);
    expect(project.runtimeErrorSignals.errorLog).toEqual(['\\bReferenceError\\b']);
  });

  /**
   * The floor moved from one field to the pair. It has to exist somewhere: a
   * project with no signal at all has no runtime-error gate, and that must not
   * be reachable by omission.
   */
  test('a project that declares no pattern anywhere is refused', async () => {
    const fixture = await createReleaseFixture();

    expect(() => managedProject(fixture, {})).toThrow('runtime-error-signals-empty');
  });
});

/**
 * `pattern.test(text)` over a whole delta answers *whether* and never *what*.
 *
 * `New runtime error in <name>: matched \bError\b` names the pattern and never
 * the line, so the reader could not see that the match was a field name inside
 * an entry the application had itself classified as a warning — which is the
 * one fact that would have ended the investigation.
 */
describe('a runtime-error refusal quotes what it matched', () => {
  test('the offending line is in the failure', async () => {
    const fixture = await createReleaseFixture();
    const project = managedProject(fixture, { combinedLog: ['\\bReferenceError\\b'] });
    const stateRoot = path.join(fixture.root, 'runtime', 'state');
    await mkdir(path.join(stateRoot, 'logs'), { recursive: true });
    const combined = path.join(stateRoot, 'logs/combined.log');
    await writeFile(combined, '{"event":"boot"}\n');
    const offsets = await captureLogOffsets(project, stateRoot);
    await writeFile(
      combined,
      '{"event":"boot"}\n{"event":"crash","message":"ReferenceError: x is not defined"}\n',
    );

    await expect(assertNoNewRuntimeErrors(project, stateRoot, offsets)).rejects.toThrow(
      '{"event":"crash","message":"ReferenceError: x is not defined"}',
    );
  });

  /* Bounded: the line is written by the application and may be very long. */
  test('a very long line is cut rather than printed whole', async () => {
    const fixture = await createReleaseFixture();
    const project = managedProject(fixture, { combinedLog: ['\\bReferenceError\\b'] });
    const stateRoot = path.join(fixture.root, 'runtime', 'state');
    await mkdir(path.join(stateRoot, 'logs'), { recursive: true });
    const combined = path.join(stateRoot, 'logs/combined.log');
    await writeFile(combined, '');
    const offsets = await captureLogOffsets(project, stateRoot);
    await writeFile(combined, `ReferenceError ${'x'.repeat(4_000)}\n`);

    const failure = await assertNoNewRuntimeErrors(project, stateRoot, offsets).catch(
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );

    expect(failure).toContain('…');
    expect(Buffer.byteLength(String(failure))).toBeLessThan(500);
  });
});

/**
 * The suite's scratch is contained by the run that creates it.
 *
 * Eighty-four test files make temporary roots under `os.tmpdir()` behind a
 * hundred and thirty-two prefixes; every one removes its own, and none of that
 * survives a killed worker or covers another file's leak. The gate runner
 * already pointed `TMPDIR` at a run-owned directory, so `bun run gates` was
 * contained and the command a person types was not: 870 release roots and 2.1GB
 * accumulated, and a release transaction was refused at `gates-running` with
 * `ENOSPC` — reported as fourteen failing tests that had nothing to do with the
 * change being released.
 */
describe('a test writes inside the scratch its run owns', () => {
  test('a fixture root lands under the run scratch, not the machine tmp', async () => {
    const fixture = await createReleaseFixture();

    /*
     * The assertion is on containment rather than on a literal path, because
     * the owner differs by caller: the gate runner sets `TMPDIR` before the
     * workers start, a bare `bun test` sets it in the preload. Either way the
     * root a fixture takes has to be inside the directory `os.tmpdir()` names.
     */
    expect(fixture.root.startsWith(`${os.tmpdir()}${path.sep}`)).toBe(true);
    const stray = await tempRoot('devkit-stray-');
    expect(stray.startsWith(`${os.tmpdir()}${path.sep}`)).toBe(true);
  });

  /* The isolation is a property of the run: nothing points at the bare default. */
  test('the run does not write into the machine default tmp', () => {
    expect(os.tmpdir()).not.toBe('/tmp');
  });
});
