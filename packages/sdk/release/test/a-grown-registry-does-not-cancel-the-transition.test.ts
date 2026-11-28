import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { ReleaseTransitionSchema } from '../../src/release-transition.ts';
import { runStageCommand, STAGE_OUTPUT_MAX_BYTES } from '../src/engine/command.ts';
import { failedReleaseResult, formatReleaseResult } from '../src/release/result.ts';
import { ReleaseCommandResultSchema } from '../src/release/result-schema.ts';
import { ReleaseUnitSchema } from '../src/release/unit-contract.ts';
import { concludeReleaseTransition } from '../src/transports/release-transition-conclude.ts';
import { createLoopbackDeployFixture } from './fixtures/loopback-host.ts';

const BEFORE = 'a'.repeat(40);
const AFTER = 'b'.repeat(40);
const PAD = 'f'.repeat(40);

/** A registry whose artifact bulk pushes it past the stage diagnostic budget. */
function grownRegistry(entries: number): string {
  const publications = [
    { release: { identity: { sha: BEFORE }, version: '2026.10.27.1' } },
    ...Array.from({ length: entries }, () => ({
      release: { identity: { sha: PAD }, version: '2026.10.27.0' },
    })),
    { release: { identity: { sha: AFTER }, version: '2026.10.29.8' } },
  ];
  return `${JSON.stringify({ schema: 'product-release-registry/v1', publications })}\n`;
}

function productUnit() {
  return ReleaseUnitSchema.parse({
    id: 'loopback-product',
    kind: 'application',
    manifest: 'package.json',
    changelog: 'CHANGELOG.md',
    tagPrefix: 'v',
    shippingPaths: ['src'],
    targets: ['linux-x64'],
    members: [],
    zeroMajorBreaking: 'minor',
  });
}

describe('a release transition past the stage diagnostic budget', () => {
  test('a registry larger than STAGE_OUTPUT_MAX_BYTES still delivers the transition', async () => {
    const fixture = await createLoopbackDeployFixture();
    await mkdir(path.join(fixture.runtimeRoot, 'releases', AFTER), { recursive: true });
    await rm(path.join(fixture.runtimeRoot, 'current'), { force: true });
    await symlink(
      path.join('releases', AFTER),
      path.join(fixture.runtimeRoot, 'current'),
    );

    const registryFile = path.join(
      fixture.root,
      'state/runtime/product-release-registry.json',
    );
    await mkdir(path.dirname(registryFile), { recursive: true });
    /* Grow until the file itself is past the diagnostic budget the read used to carry. */
    let text = grownRegistry(1);
    let entries = 1;
    while (Buffer.byteLength(text) <= STAGE_OUTPUT_MAX_BYTES + 4_096) {
      entries *= 2;
      text = grownRegistry(entries);
    }
    await Bun.write(registryFile, text);
    expect(Buffer.byteLength(text)).toBeGreaterThan(STAGE_OUTPUT_MAX_BYTES);

    const invocationId = randomUUID();
    const config = {
      ...fixture.config,
      project: {
        ...fixture.config.project,
        productRelease: {
          unit: productUnit(),
          registryFile,
          target: 'linux-x64',
        },
      },
      releaseTransition: { stateDirectory: 'runtime/transitions' },
    };
    const result = failedReleaseResult({
      command: 'deploy',
      sha: AFTER,
      invocationId,
      transport: 'direct',
      startedAt: new Date(),
      error: new Error('fixture transition failure'),
    });

    const concluded = await concludeReleaseTransition({
      config,
      result,
      servingBefore: BEFORE,
      executables: fixture.executables,
    });

    expect(concluded.observers?.transition.status).toBe('delivered');
    /* The whole registry was read: both the predecessor and the target resolved a version. */
    expect(concluded.transition?.product).toEqual({
      before: '2026.10.27.1',
      after: '2026.10.29.8',
    });
    const delivered = path.join(
      fixture.runtimeRoot,
      'state/runtime/transitions',
      `${invocationId}.json`,
    );
    expect(
      ReleaseTransitionSchema.parse(JSON.parse(await Bun.file(delivered).text())).product,
    ).toEqual({ before: '2026.10.27.1', after: '2026.10.29.8' });
  }, 60_000);

  test('an absent registry is an empty version map, not a failed delivery', async () => {
    const fixture = await createLoopbackDeployFixture();
    await mkdir(path.join(fixture.runtimeRoot, 'releases', AFTER), { recursive: true });
    await rm(path.join(fixture.runtimeRoot, 'current'), { force: true });
    await symlink(
      path.join('releases', AFTER),
      path.join(fixture.runtimeRoot, 'current'),
    );
    const config = {
      ...fixture.config,
      project: {
        ...fixture.config.project,
        productRelease: {
          unit: productUnit(),
          registryFile: path.join(fixture.root, 'state/runtime/absent-registry.json'),
          target: 'linux-x64',
        },
      },
      releaseTransition: { stateDirectory: 'runtime/transitions' },
    };
    const concluded = await concludeReleaseTransition({
      config,
      result: failedReleaseResult({
        command: 'deploy',
        sha: AFTER,
        invocationId: randomUUID(),
        transport: 'direct',
        startedAt: new Date(),
        error: new Error('fixture transition failure'),
      }),
      servingBefore: BEFORE,
      executables: fixture.executables,
    });
    expect(concluded.observers?.transition.status).toBe('delivered');
    expect(concluded.transition?.product).toEqual({ before: null, after: null });
  }, 60_000);

  test('an unreadable registry fails the transition loudly, not silently', async () => {
    const fixture = await createLoopbackDeployFixture();
    const registryFile = path.join(fixture.root, 'state/runtime/broken-registry.json');
    await mkdir(path.dirname(registryFile), { recursive: true });
    await Bun.write(registryFile, '{ not json');
    const config = {
      ...fixture.config,
      project: {
        ...fixture.config.project,
        productRelease: {
          unit: productUnit(),
          registryFile,
          target: 'linux-x64',
        },
      },
      releaseTransition: { stateDirectory: 'runtime/transitions' },
    };
    const concluded = await concludeReleaseTransition({
      config,
      result: failedReleaseResult({
        command: 'deploy',
        sha: AFTER,
        invocationId: randomUUID(),
        transport: 'direct',
        startedAt: new Date(),
        error: new Error('fixture transition failure'),
      }),
      servingBefore: BEFORE,
      executables: fixture.executables,
    });
    expect(concluded.observers?.transition.status).toBe('failed');
    expect(concluded.observers?.transition.detail).toContain(
      'release-transition-unavailable',
    );
  }, 60_000);
});

describe('the stage diagnostic budget', () => {
  test('is the pinned constant and still fails rather than truncates', async () => {
    expect(STAGE_OUTPUT_MAX_BYTES).toBe(1_048_576);
    const emit = (bytes: number) =>
      runStageCommand({
        command: 'bash',
        args: ['-c', `head -c ${bytes} /dev/zero | tr '\\0' 'a'`],
        cwd: process.cwd(),
        descendants: 'terminate-after-leader',
        timeoutMs: 20_000,
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
      });
    const exact = await emit(STAGE_OUTPUT_MAX_BYTES);
    expect(exact.stdout.length).toBe(STAGE_OUTPUT_MAX_BYTES);
    await expect(emit(STAGE_OUTPUT_MAX_BYTES + 1)).rejects.toThrow(
      'host-command-output-budget-exceeded',
    );
  }, 30_000);
});

describe('a failed transition delivery', () => {
  const observers = (
    status: 'failed' | 'not-declared',
  ): {
    transition: { status: 'failed' | 'not-declared'; detail: string | null };
    hook: { status: 'not-declared'; detail: null };
  } => ({
    transition: {
      status,
      detail: status === 'failed' ? 'release-transition-unavailable: why' : null,
    },
    hook: { status: 'not-declared', detail: null },
  });

  test('is named on a successful release and stays silent when not declared', () => {
    const base = ReleaseCommandResultSchema.parse({
      schemaVersion: 4,
      command: 'deploy',
      status: 'succeeded',
      sha: AFTER,
      transport: 'actions',
      runId: null,
      invocationId: null,
      observation: null,
      startedAt: '2026-10-29T00:00:00.000Z',
      finishedAt: '2026-10-29T00:00:42.000Z',
      durationMs: 42_000,
      stages: [],
      verificationOperations: [],
      activationOperations: [],
      processActions: {},
      processDecisions: {},
      processActivation: null,
      recovery: null,
      recoverySteps: [],
      recoveryReasons: [],
      serviceAvailability: {
        status: 'not-measured',
        targetBindingStrategy: 'disruptive',
        interruptionMs: null,
      },
      publication: null,
      probes: {},
      reportPaths: [],
      slo: null,
      failure: null,
      orchestration: [],
      unattributedOrchestration: [],
      cleanup: null,
      freshVerification: null,
      plan: null,
      plannedStages: null,
      database: null,
      candidate: null,
      mirror: null,
      prepareCache: null,
      buildCaches: [],
    });
    expect(
      formatReleaseResult(
        ReleaseCommandResultSchema.parse({ ...base, observers: observers('failed') }),
      ),
    ).toContain('  transition  failed: release-transition-unavailable: why');
    expect(
      formatReleaseResult(
        ReleaseCommandResultSchema.parse({
          ...base,
          observers: observers('not-declared'),
        }),
      ),
    ).not.toContain('transition');
  });

  test('is named on a failed release too', () => {
    const failed = failedReleaseResult({
      command: 'deploy',
      sha: AFTER,
      transport: 'direct',
      startedAt: new Date(),
      error: new Error('stage failed'),
    });
    expect(
      formatReleaseResult(
        ReleaseCommandResultSchema.parse({ ...failed, observers: observers('failed') }),
      ),
    ).toContain('  transition  failed: release-transition-unavailable: why');
  });
});
