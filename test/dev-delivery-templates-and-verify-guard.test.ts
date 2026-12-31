import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { formatDevGenerationName } from '../packages/sdk/release/src/node/update/dev-build.ts';
import { admitRun } from '../packages/sdk/release/src/run/admission.ts';
import type {
  NodeQueueHolder,
  NodeQueueSnapshot,
  NodeQueueWaiter,
} from '../packages/sdk/release/src/run/node-queue.ts';
import { writeNodeSettings } from '../packages/sdk/release/test/fixtures/node-settings.ts';
import { sha256Hex } from '../packages/sdk/src/canonical-json.ts';
import { fileSha256 } from '../packages/sdk/src/file-sha256.ts';
import {
  discoverNpmDevkitDeclarations,
  validateDeclaredPins,
} from '../packages/sdk/src/installed-npm-declarations.ts';
import type { NodeRunProgress } from '../packages/sdk/src/run-progress-contract.ts';
import { assertNoActiveVerifyForConsumer } from '../scripts/dev-delivery/active-run-guard.ts';
import { type PackedDevBuild, REPOSITORY_ROOT } from '../scripts/dev-delivery/pack.ts';
import { deliverDevkitPreviewToConsumers } from '../scripts/dev-delivery.ts';
import { linuxTest } from './fixtures/native-required.ts';
import { packSdkArtifact } from './fixtures/pack-sdk-artifact.ts';
import { runProcess, spawnUnderTest } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

function makeHolder(overrides: Partial<NodeQueueHolder> = {}): NodeQueueHolder {
  return {
    id: randomUUID(),
    label: 'consumer-verify',
    pid: 42_424,
    admittedAt: '2026-12-16T09:00:00.000Z',
    memoryMb: 4096,
    project: 'example-consumer',
    scope: null,
    launchedBy: null,
    kind: 'verify',
    task: null,
    initiator: null,
    actor: null,
    raised: null,
    shortPlace: false,
    usualMs: null,
    outOfTurn: null,
    ...overrides,
  };
}

function makeWaiter(overrides: Partial<NodeQueueWaiter> = {}): NodeQueueWaiter {
  return {
    id: null,
    waitId: randomUUID(),
    position: 1,
    label: 'queued-verify',
    pid: 42_425,
    project: 'example-consumer',
    priority: 10,
    waitingSince: '2026-12-16T09:00:05.000Z',
    waitSeconds: 3600,
    scope: null,
    launchedBy: null,
    kind: 'verify',
    task: null,
    initiator: null,
    actor: null,
    raised: null,
    short: false,
    whyLong: null,
    usualMs: null,
    expectedWaitMs: null,
    earlierDevkit: false,
    ...overrides,
  };
}

function makeProgress(
  admissionId: string,
  overrides: Partial<NodeRunProgress> = {},
): NodeRunProgress {
  return {
    id: randomUUID(),
    parentId: null,
    admissionId,
    namedRunId: null,
    scope: null,
    project: 'example-consumer',
    cwd: null,
    label: 'consumer-verify',
    kind: 'verify',
    pid: 42_424,
    planDigest: 'a'.repeat(64),
    status: 'running',
    startedAt: '2026-12-16T09:00:00.000Z',
    updatedAt: '2026-12-16T09:00:01.000Z',
    finishedAt: null,
    durationMs: null,
    totalSteps: 1,
    totalWaves: 1,
    completedSteps: 0,
    currentStep: null,
    failedStep: null,
    steps: [
      {
        name: 'verify',
        number: 1,
        wave: 1,
        status: 'running',
        startedAt: '2026-12-16T09:00:00.000Z',
        finishedAt: null,
        durationMs: null,
      },
    ],
    previousSuccess: null,
    ...overrides,
  };
}

function okQueue(
  holders: NodeQueueHolder[],
  waiters: NodeQueueWaiter[] = [],
): NodeQueueSnapshot {
  return {
    status: 'ok',
    observedAt: '2026-12-16T09:00:10.000Z',
    concurrentRuns: 1,
    shortPlaces: 1,
    holders,
    waiters,
    raises: [],
  };
}

describe('discoverNpmDevkitDeclarations published package template exclusion', () => {
  test('skips standalone manifests shipped inside a publishable package files payload while keeping workspace, private-package, negated, and canonical release boundaries', async () => {
    const root = await tempRoot('discover-published-templates-');
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({
        name: 'example-monorepo',
        private: true,
        workspaces: ['packages/*'],
        devDependencies: { stitchdevkit: '0.314.0' },
      }),
    );

    const starterPkg = path.join(root, 'packages/create-starter');
    await mkdir(path.join(starterPkg, 'template/packages/web'), { recursive: true });
    await mkdir(path.join(starterPkg, 'templates/agent'), { recursive: true });
    await mkdir(path.join(starterPkg, 'template/ignored/sub'), { recursive: true });
    await writeFile(
      path.join(starterPkg, 'package.json'),
      JSON.stringify({
        name: 'create-starter',
        version: '1.0.0',
        files: ['dist', 'template/**/*', 'templates/*', '!template/**/ignored/**'],
      }),
    );
    await writeFile(
      path.join(starterPkg, 'template/package.json'),
      JSON.stringify({
        name: 'starter-template',
        private: true,
        devDependencies: { stitchdevkit: '0.312.0' },
      }),
    );
    /* Unrendered template placeholder must be skipped before JSON parsing. */
    await writeFile(
      path.join(starterPkg, 'template/packages/web/package.json'),
      '{ "name": {{PROJECT_NAME}} }',
    );
    await writeFile(
      path.join(starterPkg, 'templates/agent/package.json'),
      JSON.stringify({
        name: 'agent-template',
        private: true,
        devDependencies: { stitchdevkit: '0.311.0' },
      }),
    );
    /* Negated entry in `files` is NOT published payload and remains discovered. */
    await writeFile(
      path.join(starterPkg, 'template/ignored/sub/package.json'),
      JSON.stringify({
        name: 'not-published',
        private: true,
        devDependencies: { stitchdevkit: '0.314.0' },
      }),
    );

    /* Private workspace package with `files` does NOT hide standalone manifests. */
    const privatePkg = path.join(root, 'packages/private-pkg');
    await mkdir(path.join(privatePkg, 'nested'), { recursive: true });
    await writeFile(
      path.join(privatePkg, 'package.json'),
      JSON.stringify({
        name: 'private-pkg',
        private: true,
        files: ['nested/**/*'],
      }),
    );
    await writeFile(
      path.join(privatePkg, 'nested/package.json'),
      JSON.stringify({
        name: 'private-nested',
        private: true,
        devDependencies: { stitchdevkit: '0.314.0' },
      }),
    );

    /* Workspace member and canonical scripts/release stay discovered. */
    const corePkg = path.join(root, 'packages/core');
    await mkdir(corePkg, { recursive: true });
    await writeFile(
      path.join(corePkg, 'package.json'),
      JSON.stringify({
        name: 'core',
        version: '1.0.0',
        devDependencies: { stitchdevkit: '0.314.0' },
      }),
    );
    await mkdir(path.join(root, 'scripts/release'), { recursive: true });
    await writeFile(
      path.join(root, 'scripts/release/package.json'),
      JSON.stringify({
        name: 'release-boundary',
        private: true,
        devDependencies: { stitchdevkit: '0.314.0' },
      }),
    );

    const discovered = await discoverNpmDevkitDeclarations(root);
    expect(discovered.status).toBe('declared');
    if (discovered.status !== 'declared') return;

    const relatives = discovered.declarations.map((entry) => entry.relative).sort();
    expect(relatives).toEqual([
      'package.json',
      'packages/core/package.json',
      'packages/create-starter/template/ignored/sub/package.json',
      'packages/private-pkg/nested/package.json',
      'scripts/release/package.json',
    ]);
    const validated = validateDeclaredPins(discovered.declarations);
    expect(validated.version).toBe('0.314.0');
  });

  test('never excludes canonical root scripts/release/package.json even when root is publishable with files: ["."]', async () => {
    const root = await tempRoot('discover-canonical-release-exempt-');
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({
        name: 'publishable-root',
        version: '1.0.0',
        files: ['.'],
        devDependencies: { stitchdevkit: '0.314.0' },
      }),
    );
    await mkdir(path.join(root, 'scripts/release'), { recursive: true });
    await writeFile(
      path.join(root, 'scripts/release/package.json'),
      JSON.stringify({
        name: 'root-release',
        private: true,
        devDependencies: { stitchdevkit: '0.314.0' },
      }),
    );
    await mkdir(path.join(root, 'template'), { recursive: true });
    await writeFile(
      path.join(root, 'template/package.json'),
      JSON.stringify({
        name: 'shipped-template',
        private: true,
        devDependencies: { stitchdevkit: '0.310.0' },
      }),
    );

    const discovered = await discoverNpmDevkitDeclarations(root);
    expect(discovered.status).toBe('declared');
    if (discovered.status !== 'declared') return;
    expect(discovered.declarations.map((entry) => entry.relative).sort()).toEqual([
      'package.json',
      'scripts/release/package.json',
    ]);
  });
});

describe('dev:deliver leaves published scaffold templates untouched', () => {
  test('delivers working tree to consumer root without rewriting a publishable starter template manifest or lockfile', async () => {
    const root = await tempRoot('dev-delivery-scaffold-untouched-');
    const consumerRoot = path.join(root, 'consumer');
    const templateDir = path.join(consumerRoot, 'packages/create-app/template');
    await mkdir(templateDir, { recursive: true });

    await writeFile(
      path.join(consumerRoot, 'package.json'),
      `${JSON.stringify(
        {
          name: 'example-framework',
          private: true,
          workspaces: ['packages/*'],
          devDependencies: { stitchdevkit: '0.314.0' },
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(
      path.join(consumerRoot, 'packages/create-app/package.json'),
      `${JSON.stringify(
        {
          name: 'create-app',
          version: '1.0.0',
          files: ['dist', 'template/**/*'],
        },
        null,
        2,
      )}\n`,
    );
    const originalTemplatePkg = `${JSON.stringify(
      {
        name: 'example-starter',
        private: true,
        devDependencies: { stitchdevkit: '0.312.0' },
      },
      null,
      2,
    )}\n`;
    const originalTemplateLock =
      '{\n  "lockfileVersion": 1,\n  "sentinel": "untouched"\n}\n';
    await writeFile(path.join(templateDir, 'package.json'), originalTemplatePkg);
    await writeFile(path.join(templateDir, 'bun.lock'), originalTemplateLock);

    const sdkRoot = path.join(REPOSITORY_ROOT, 'packages/sdk');
    const packed = await packSdkArtifact(sdkRoot, path.join(root, 'packed-sdk'));
    const sdkVersion = String(
      JSON.parse(await readFile(path.join(sdkRoot, 'package.json'), 'utf8')).version,
    );
    const buildHash = await fileSha256(packed.archivePath);
    const build: PackedDevBuild = {
      version: sdkVersion,
      buildHash,
      generationName: formatDevGenerationName(sdkVersion, buildHash),
      tarballName: path.basename(packed.archivePath),
      tarballPath: packed.archivePath,
      suiteRoot: path.dirname(packed.archivePath),
      release: async () => {},
    };
    try {
      const [delivered] = await deliverDevkitPreviewToConsumers({
        consumerRoots: [consumerRoot],
        build,
        source: { commit: 'a'.repeat(40), dirty: true },
        confirm: true,
      });
      expect(delivered?.status).toBe('previewed');

      /* Root manifest points at the vendor preview archive, while the starter template is byte-identical. */
      const liveRootPkg = JSON.parse(
        await readFile(path.join(consumerRoot, 'package.json'), 'utf8'),
      );
      expect(liveRootPkg.devDependencies.stitchdevkit).toContain(
        'file:./vendor/stitchdevkit/stitchdevkit-preview-',
      );
      expect(await readFile(path.join(templateDir, 'package.json'), 'utf8')).toBe(
        originalTemplatePkg,
      );
      expect(await readFile(path.join(templateDir, 'bun.lock'), 'utf8')).toBe(
        originalTemplateLock,
      );

      /* Discovery on the consumer root sees only the previewed root, never the starter template. */
      const discovered = await discoverNpmDevkitDeclarations(consumerRoot);
      expect(discovered.status).toBe('declared');
      if (discovered.status === 'declared') {
        expect(discovered.declarations.map((entry) => entry.relative)).toEqual([
          'package.json',
        ]);
      }

      /* Receipt records only package.json in declaredSpecs, never the skipped starter template. */
      const receiptRaw = JSON.parse(
        await readFile(
          path.join(consumerRoot, '.devkit/previews/stitchdevkit.json'),
          'utf8',
        ),
      );
      expect(receiptRaw.declaredSpecs).toEqual({ 'package.json': '0.314.0' });
    } finally {
      await build.release();
    }
  }, 120_000);
});

describe('active verify queue guard before consumer dev:deliver --preview', () => {
  linuxTest(
    'refuses delivery and leaves all files untouched while a live verify holder runs in the same checkout, allows sibling checkout, and succeeds after release',
    async () => {
      const work = await tempRoot('dev-delivery-live-verify-guard-');
      const consumerRoot = path.join(work, 'consumer');
      const siblingRoot = path.join(work, 'consumer-sibling');
      const stateRoot = path.join(work, 'node-state');
      const etcDir = path.join(work, 'etc/stitchdevkit');
      const profileFile = path.join(etcDir, 'profile.json');
      await mkdir(consumerRoot, { recursive: true });
      await mkdir(siblingRoot, { recursive: true });
      await mkdir(stateRoot, { recursive: true });
      await mkdir(etcDir, { recursive: true });

      const originalPkg = `${JSON.stringify(
        {
          name: 'example-consumer',
          private: true,
          devDependencies: { stitchdevkit: '0.314.0' },
        },
        null,
        2,
      )}\n`;
      await writeFile(path.join(consumerRoot, 'package.json'), originalPkg);
      await writeFile(path.join(siblingRoot, 'package.json'), originalPkg);
      await writeFile(
        profileFile,
        JSON.stringify({
          schema: 'host-apps-profile/v1',
          nodeId: 'test-node',
          stateRoot,
        }),
      );
      await writeNodeSettings(etcDir, {
        'run-budget': { memoryMb: 1024, cpuPercent: 200, scratchMb: 512 },
        places: 1,
        'queue-folder': stateRoot,
      });

      /* Real living child process in consumerRoot (simulating `devkit run --kind verify -- <cmd>` without run-progress). */
      const sleeper = spawnUnderTest(
        [process.execPath, '-e', 'setInterval(() => {}, 1000)'],
        {
          cwd: consumerRoot,
          stdin: 'ignore',
          stdout: 'ignore',
          stderr: 'ignore',
          timeout: 30_000,
        },
      );

      let releaseAdmission: (() => Promise<void>) | undefined;
      try {
        const admission = await admitRun({
          stateRoot,
          concurrentRuns: 1,
          label: 'example-verify',
          pid: sleeper.pid,
          kind: 'verify',
          project: 'example-consumer',
        });
        expect(admission.status).toBe('admitted');
        if (admission.status !== 'admitted') return;
        releaseAdmission = admission.release;

        const pkgSrc = path.join(work, 'fake-sdk');
        const pkgOut = path.join(work, 'fake-out');
        await mkdir(pkgSrc, { recursive: true });
        await mkdir(pkgOut, { recursive: true });
        await writeFile(
          path.join(pkgSrc, 'package.json'),
          JSON.stringify({ name: 'stitchdevkit', version: '0.316.0' }),
        );
        expect(
          (
            await runProcess(
              ['bun', 'pm', 'pack', '--destination', pkgOut, '--quiet'],
              pkgSrc,
            )
          ).exitCode,
        ).toBe(0);
        const tarballPath = path.join(pkgOut, 'stitchdevkit-0.316.0.tgz');
        const buildHash = sha256Hex(await readFile(tarballPath));
        const fakeBuild = { buildHash, tarballPath };
        const source = { commit: 'b'.repeat(40), dirty: false };

        /* Same checkout: refused before touching any files. */
        await expect(
          deliverDevkitPreviewToConsumers({
            consumerRoots: [consumerRoot],
            build: fakeBuild,
            source,
            confirm: true,
            activeVerifyGuard: { profileFile },
          }),
        ).rejects.toThrow(/dev-delivery-active-verify-refused.*example-verify/);
        expect(await readFile(path.join(consumerRoot, 'package.json'), 'utf8')).toBe(
          originalPkg,
        );
        expect(
          await Bun.file(
            path.join(consumerRoot, '.devkit/previews/stitchdevkit.json'),
          ).exists(),
        ).toBeFalse();

        /* Sibling checkout with identical project name: NOT refused because /proc/<pid>/cwd points at consumerRoot. */
        const [siblingDryRun] = await deliverDevkitPreviewToConsumers({
          consumerRoots: [siblingRoot],
          build: fakeBuild,
          source,
          confirm: false,
          activeVerifyGuard: { profileFile },
        });
        expect(siblingDryRun?.status).toBe('dry-run');

        /* Once the verify run releases its place, delivery proceeds cleanly. */
        await releaseAdmission();
        releaseAdmission = undefined;
        const [afterRelease] = await deliverDevkitPreviewToConsumers({
          consumerRoots: [consumerRoot],
          build: fakeBuild,
          source,
          confirm: false,
          activeVerifyGuard: { profileFile },
        });
        expect(afterRelease?.status).toBe('dry-run');
      } finally {
        await releaseAdmission?.();
        sleeper.kill();
        await sleeper.exited;
      }
    },
  );

  test('enforces Tier 1 run-progress cwd, Tier 2 gone vs unavailable fallback to Tier 3 project, queued waiters, non-blocking kinds, and unavailable queue fail-closed', async () => {
    const work = await tempRoot('dev-delivery-verify-tiers-');
    const consumerRoot = path.join(work, 'repo');
    const otherRoot = path.join(work, 'other-repo');
    await mkdir(path.join(consumerRoot, 'packages/app'), { recursive: true });
    await mkdir(otherRoot, { recursive: true });

    /* Tier 1: legacy holder with kind: null resolved via running run-progress kind='verify' and nested cwd. */
    const legacyHolder = makeHolder({ kind: null, label: 'legacy-verify' });
    await expect(
      assertNoActiveVerifyForConsumer(consumerRoot, {
        readQueue: async () => okQueue([legacyHolder]),
        readProgressRuns: async () => [
          makeProgress(legacyHolder.id, {
            kind: 'verify',
            cwd: path.join(consumerRoot, 'packages/app'),
          }),
        ],
        readProcessCwd: async () => ({ status: 'unavailable' }),
        readConsumerProject: async () => null,
      }),
    ).rejects.toThrow(
      /dev-delivery-active-verify-refused.*legacy-verify.*run-progress cwd/,
    );

    /* Tier 1 negative control: known run-progress cwd in otherRoot does NOT block consumerRoot even with matching project name. */
    const otherCwdHolder = makeHolder({ project: 'example-consumer' });
    await expect(
      assertNoActiveVerifyForConsumer(consumerRoot, {
        readQueue: async () => okQueue([otherCwdHolder]),
        readProgressRuns: async () => [
          makeProgress(otherCwdHolder.id, { cwd: otherRoot }),
        ],
        readProcessCwd: async () => ({ status: 'ok', cwd: consumerRoot }),
        readConsumerProject: async () => 'example-consumer',
      }),
    ).resolves.toBeUndefined();

    /* Tier 2 gone (ENOENT/ESRCH): does NOT fall through to Tier 3 project match. */
    await expect(
      assertNoActiveVerifyForConsumer(consumerRoot, {
        readQueue: async () => okQueue([makeHolder({ project: 'example-consumer' })]),
        readProgressRuns: async () => [],
        readProcessCwd: async () => ({ status: 'gone' }),
        readConsumerProject: async () => 'example-consumer',
      }),
    ).resolves.toBeUndefined();

    /* Tier 2 unavailable (e.g. macOS or EACCES): falls back to Tier 3 project attribution. */
    await expect(
      assertNoActiveVerifyForConsumer(consumerRoot, {
        readQueue: async () =>
          okQueue([
            makeHolder({ label: 'cross-user-verify', project: 'example-consumer' }),
          ]),
        readProgressRuns: async () => [],
        readProcessCwd: async () => ({ status: 'unavailable' }),
        readConsumerProject: async () => 'example-consumer',
      }),
    ).rejects.toThrow(
      /dev-delivery-active-verify-refused.*cross-user-verify.*project example-consumer/,
    );

    /* Queued verify waiter on same checkout refuses before delivery mutates files. */
    await expect(
      assertNoActiveVerifyForConsumer(consumerRoot, {
        readQueue: async () => okQueue([], [makeWaiter()]),
        readProcessCwd: async () => ({ status: 'ok', cwd: consumerRoot }),
        readConsumerProject: async () => 'example-consumer',
      }),
    ).rejects.toThrow(
      /dev-delivery-active-verify-refused.*queued verify run "queued-verify"/,
    );

    /* Non-blocking kind ('build') on the same checkout is allowed. */
    await expect(
      assertNoActiveVerifyForConsumer(consumerRoot, {
        readQueue: async () => okQueue([makeHolder({ kind: 'build' })]),
        readProgressRuns: async () => [],
        readProcessCwd: async () => ({ status: 'ok', cwd: consumerRoot }),
        readConsumerProject: async () => 'example-consumer',
      }),
    ).resolves.toBeUndefined();

    /* Unreadable/corrupt queue fails closed. */
    await expect(
      assertNoActiveVerifyForConsumer(consumerRoot, {
        readQueue: async () => ({
          status: 'unavailable',
          observedAt: '2026-12-16T09:00:10.000Z',
          reason: 'registry-unreadable',
          detail: 'corrupt JSON',
        }),
      }),
    ).rejects.toThrow(/dev-delivery-verify-queue-unavailable.*registry-unreadable/);

    /* Child directory starting with `..` (e.g. `..work`) is inside consumerRoot and still matches. */
    const dotdotChild = path.join(consumerRoot, '..work');
    await mkdir(dotdotChild, { recursive: true });
    await expect(
      assertNoActiveVerifyForConsumer(consumerRoot, {
        readQueue: async () => okQueue([makeHolder({ label: 'dotdot-child-verify' })]),
        readProgressRuns: async () => [],
        readProcessCwd: async () => ({ status: 'ok', cwd: dotdotChild }),
        readConsumerProject: async () => null,
      }),
    ).rejects.toThrow(/dev-delivery-active-verify-refused.*dotdot-child-verify/);
  });

  test('respects DEVKIT_REFUSE_REAL_NODE_ROOT=1 without DEVKIT_NODE_ROOT both ambiently and with explicit profileFile', async () => {
    const work = await tempRoot('dev-delivery-refuse-real-node-root-');
    const consumerRoot = path.join(work, 'consumer');
    const etcDir = path.join(work, 'etc/stitchdevkit');
    const profileFile = path.join(etcDir, 'profile.json');
    await mkdir(consumerRoot, { recursive: true });
    await mkdir(etcDir, { recursive: true });
    await writeFile(
      profileFile,
      JSON.stringify({
        schema: 'host-apps-profile/v1',
        nodeId: 'test-node',
        stateRoot: path.join(work, 'state'),
      }),
    );

    const guardModule = path.resolve(
      import.meta.dir,
      '../scripts/dev-delivery/active-run-guard.ts',
    );
    const driver = path.join(work, 'probe.ts');
    await writeFile(
      driver,
      [
        `import { assertNoActiveVerifyForConsumer } from ${JSON.stringify(guardModule)};`,
        `await assertNoActiveVerifyForConsumer(${JSON.stringify(consumerRoot)});`,
        `await assertNoActiveVerifyForConsumer(${JSON.stringify(consumerRoot)}, { profileFile: ${JSON.stringify(profileFile)} });`,
        "console.log('ok');",
      ].join('\n'),
    );

    const { exitCode, stdout, stderr } = await runProcess(
      [process.execPath, driver],
      work,
      {
        exact: true,
        environment: {
          PATH: Bun.env.PATH ?? '/usr/bin:/bin',
          HOME: work,
          DEVKIT_REFUSE_REAL_NODE_ROOT: '1',
        },
      },
    );
    expect(stderr).toBe('');
    expect(exitCode).toBe(0);
    expect(stdout.trim()).toBe('ok');
  });

  test('multi-consumer preview preflight refuses before mutating consumer 1 when consumer 2 has an active verify', async () => {
    const work = await tempRoot('dev-delivery-multi-consumer-preflight-');
    const consumerOne = path.join(work, 'consumer-one');
    const consumerTwo = path.join(work, 'consumer-two');
    await mkdir(consumerOne, { recursive: true });
    await mkdir(consumerTwo, { recursive: true });
    const manifestOne = `${JSON.stringify(
      {
        name: 'consumer-one',
        private: true,
        devDependencies: { stitchdevkit: '0.314.0' },
      },
      null,
      2,
    )}\n`;
    const manifestTwo = `${JSON.stringify(
      {
        name: 'consumer-two',
        private: true,
        devDependencies: { stitchdevkit: '0.314.0' },
      },
      null,
      2,
    )}\n`;
    await writeFile(path.join(consumerOne, 'package.json'), manifestOne);
    await writeFile(path.join(consumerTwo, 'package.json'), manifestTwo);

    const fakeBuild = {
      version: '0.316.0',
      buildHash: 'c'.repeat(64),
      generationName: `0.316.0-dev.${'c'.repeat(12)}`,
      tarballName: 'stitchdevkit-0.316.0.tgz',
      tarballPath: path.join(work, 'fake.tgz'),
      suiteRoot: work,
      release: async () => {},
    };

    await expect(
      deliverDevkitPreviewToConsumers({
        consumerRoots: [consumerOne, consumerTwo],
        build: fakeBuild,
        source: { commit: 'd'.repeat(40), dirty: false },
        confirm: true,
        activeVerifyGuard: {
          readQueue: async () =>
            okQueue([
              makeHolder({ label: 'consumer-two-verify', project: 'consumer-two' }),
            ]),
          readProgressRuns: async () => [],
          readProcessCwd: async () => ({ status: 'ok', cwd: consumerTwo }),
          readConsumerProject: async (dir) => path.basename(dir),
        },
      }),
    ).rejects.toThrow(/dev-delivery-active-verify-refused.*consumer-two-verify/);

    expect(await readFile(path.join(consumerOne, 'package.json'), 'utf8')).toBe(
      manifestOne,
    );
    expect(
      await Bun.file(
        path.join(consumerOne, '.devkit/previews/stitchdevkit.json'),
      ).exists(),
    ).toBeFalse();
  });
});
