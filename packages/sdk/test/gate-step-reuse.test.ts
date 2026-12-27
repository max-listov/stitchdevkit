import { describe, expect, test } from 'bun:test';
import {
  chmod,
  mkdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { commit, git } from '../../../test/fixtures/git.ts';
import { runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import metadata from '../package.json';
import { typecheckedBy } from '../quality/test/fixtures/typescript-project.ts';
import { candidateGateProof } from '../src/accountability/attestation-check.ts';
import { excludedFromDigest } from '../src/accountability/gate-reuse.ts';
import { loadSelf } from '../src/accountability/inspect.ts';
import { ConsumerGateDeclarationSchema } from '../src/accountability/schemas.ts';
import { computeGateStepDigests } from '../src/accountability/step-digests.ts';
import { planStepReuse } from '../src/accountability/step-reuse.ts';
import { reusedGateBeforePlace, verifySelf } from '../src/accountability/verify.ts';
import {
  type GateAttestation,
  gateToolIdentity,
  readGateAttestation,
} from '../src/gate-attestation.ts';
import {
  formatRunProgressEnvironment,
  RUN_PROGRESS_ENVIRONMENT,
} from '../src/run-progress-contract.ts';
import { readRunProgressFiles } from '../src/run-progress-files.ts';
import { WAVE_CONCURRENCY_ENV } from '../src/wave-runner.ts';
import { accountabilityConsumer } from './fixtures/accountability-consumer.ts';
import { createTestOrigin, signedTestRecord } from './fixtures/signed-origin.ts';

const tempRoot = temporaryRoots();
const VERIFY_CLI = path.resolve(import.meta.dir, '../src/consumer-verify-cli.ts');
const QUALITY_CLI = path.resolve(import.meta.dir, '../quality/src/semantic-cli.ts');
const BIOME = path.resolve(import.meta.dir, '../../../node_modules/.bin/biome');
const QUALITY = `bun ${QUALITY_CLI} check`;
const UNTIL_MODULE = new URL('../../../test/fixtures/until.ts', import.meta.url).pathname;

function countingCheck(counterFile: string): string {
  return `echo x >> ${counterFile}`;
}

async function runCount(counterFile: string): Promise<number> {
  const raw = await Bun.file(counterFile)
    .text()
    .catch(() => '');
  return raw.split('\n').filter(Boolean).length;
}

function isolatedProgressEnv(progressRoot: string): Record<string, string> {
  return {
    [RUN_PROGRESS_ENVIRONMENT]: formatRunProgressEnvironment({
      root: progressRoot,
      runId: null,
      parentId: null,
      admissionId: null,
      namedRunId: null,
      label: null,
      project: null,
      scope: null,
      visibility: 'private',
    }),
  };
}

async function setupQualityFixture(
  root: string,
  scanRoots: readonly string[],
  outside?: readonly { readonly path: string; readonly reason: string }[],
): Promise<void> {
  await writeFile(path.join(root, '.gitignore'), '.devkit/archives/\nnode_modules/\n');
  await mkdir(path.join(root, 'node_modules/.bin'), { recursive: true });
  await symlink(BIOME, path.join(root, 'node_modules/.bin/biome'));
  for (const scanRoot of scanRoots) {
    await mkdir(path.join(root, scanRoot), { recursive: true });
    await writeFile(path.join(root, scanRoot, 'index.ts'), 'console.log("ok", true);\n');
  }
  await typecheckedBy(
    root,
    scanRoots.map((entry) => `${entry}/**/*.ts`),
  );
  await writeFile(
    path.join(root, 'biome.json'),
    JSON.stringify({
      root: true,
      formatter: { enabled: false },
      files: { includes: scanRoots.map((entry) => `${entry}/**`) },
    }),
  );
  await writeFile(
    path.join(root, '.passport.json'),
    `${JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'owner/fixture' },
      rules: { noBiomeProfile: 'a fixture', scan: { roots: [...scanRoots], outside } },
    })}\n`,
  );
}

describe('ConsumerGateDeclarationSchema steps, waves and input patterns', () => {
  test('supports steps-only declarations, idempotent round-trip through .pipe() and rejects malformed inputs', () => {
    const raw = {
      schemaVersion: 1,
      maxConcurrency: 2,
      sharedInputs: ['package.json', 'packages/shared/**'],
      steps: [
        { name: 'pkg-a', command: 'bun run test:a', wave: 1, inputs: ['packages/a/**'] },
        { name: 'pkg-b', command: 'bun run test:b', wave: 1, inputs: ['packages/b/**'] },
        { name: 'whole', command: 'bun run check:all', wave: 5 },
      ],
    };
    const parsed = ConsumerGateDeclarationSchema.parse(raw);
    expect(parsed.commands).toEqual([
      'bun run test:a',
      'bun run test:b',
      'bun run check:all',
    ]);
    /* Idempotent round-trip for `.pipe(ConsumerGateDeclarationSchema)` consumers. */
    const piped = z.unknown().pipe(ConsumerGateDeclarationSchema).parse(parsed);
    expect(piped.commands).toEqual(parsed.commands);
    expect(piped.steps).toEqual(parsed.steps);

    /* Mismatched commands + steps refused. */
    expect(() =>
      ConsumerGateDeclarationSchema.parse({
        ...raw,
        commands: ['bun run test:a', 'bun run different', 'bun run check:all'],
      }),
    ).toThrow('match steps.map');

    /* Neither commands nor steps refused. */
    expect(() => ConsumerGateDeclarationSchema.parse({ schemaVersion: 1 })).toThrow(
      'commands or steps',
    );

    /* maxConcurrency / sharedInputs without steps refused. */
    expect(() =>
      ConsumerGateDeclarationSchema.parse({
        schemaVersion: 1,
        commands: ['true'],
        maxConcurrency: 2,
      }),
    ).toThrow('maxConcurrency requires steps');
    expect(() =>
      ConsumerGateDeclarationSchema.parse({
        schemaVersion: 1,
        commands: ['true'],
        sharedInputs: ['package.json'],
      }),
    ).toThrow('sharedInputs requires steps');

    /* Duplicate names, partial waves, decreasing waves refused. */
    expect(() =>
      ConsumerGateDeclarationSchema.parse({
        schemaVersion: 1,
        steps: [
          { name: 'dup', command: 'true', wave: 1 },
          { name: 'dup', command: 'true', wave: 1 },
        ],
      }),
    ).toThrow('duplicate gate step name');
    expect(() =>
      ConsumerGateDeclarationSchema.parse({
        schemaVersion: 1,
        steps: [
          { name: 'a', command: 'true', wave: 1 },
          { name: 'b', command: 'true' },
        ],
      }),
    ).toThrow('either every gate step declares wave or none do');
    expect(() =>
      ConsumerGateDeclarationSchema.parse({
        schemaVersion: 1,
        steps: [
          { name: 'a', command: 'true', wave: 2 },
          { name: 'b', command: 'true', wave: 1 },
        ],
      }),
    ).toThrow('must not decrease');

    /* Unsafe patterns & catch-all globs in scoped step.inputs refused. */
    for (const bad of ['!packages/a/**', '/abs/path', 'a\\b', './a', 'a/../b', '']) {
      expect(() =>
        ConsumerGateDeclarationSchema.parse({
          schemaVersion: 1,
          steps: [{ name: 'a', command: 'true', inputs: [bad] }],
        }),
      ).toThrow();
      expect(() =>
        ConsumerGateDeclarationSchema.parse({
          schemaVersion: 1,
          sharedInputs: [bad],
          steps: [{ name: 'a', command: 'true' }],
        }),
      ).toThrow();
    }
    for (const catchAll of ['**', '**/*', '*', '**/**']) {
      expect(() =>
        ConsumerGateDeclarationSchema.parse({
          schemaVersion: 1,
          steps: [{ name: 'a', command: 'true', inputs: [catchAll] }],
        }),
      ).toThrow('catch-all');
    }
  });
});

describe('devkit verify --gate parallel waves and JSON stdout integrity', () => {
  test('parallel wave overlaps in real time and keeps devkit verify --gate stdout valid JSON', async () => {
    const root = await tempRoot('verify-waves-cli-');
    const origin = await createTestOrigin({ root: path.join(root, 'origin') });
    const nodeRoot = path.join(root, 'node');
    const profile = path.join(nodeRoot, 'etc/stitchdevkit/origin-profile.json');
    const publicKeyPath = path.join(root, 'origin.pem');
    await mkdir(path.dirname(profile), { recursive: true });
    await writeFile(publicKeyPath, origin.publicKeyPem);
    await writeFile(
      profile,
      JSON.stringify({
        schema: 'consumer-origin-profile/v1',
        originRoot: origin.originRoot,
        publicKeyPath,
      }),
    );

    const consumer = path.join(root, 'consumer');
    const archive = 'stitchdevkit-1.2.3.tgz';
    await mkdir(path.join(consumer, '.devkit/archives'), { recursive: true });
    await writeFile(path.join(consumer, '.devkit/archives', archive), 'artifact');
    await writeFile(path.join(consumer, '.gitignore'), '.devkit/archives/\n');
    await writeFile(
      path.join(consumer, 'package.json'),
      `${JSON.stringify({ devDependencies: { stitchdevkit: `file:.devkit/archives/${archive}` } })}\n`,
    );

    const aStarted = path.join(root, 'a.started');
    const bStarted = path.join(root, 'b.started');
    const aScript = path.join(root, 'a.ts');
    const bScript = path.join(root, 'b.ts');
    await writeFile(
      aScript,
      `import { until } from ${JSON.stringify(UNTIL_MODULE)};
console.log('noisy-stdout-from-a');
await Bun.write(${JSON.stringify(aStarted)}, Bun.env[${JSON.stringify(WAVE_CONCURRENCY_ENV)}] ?? '');
await until(() => Bun.file(${JSON.stringify(bStarted)}).exists(), 15_000);
`,
    );
    await writeFile(
      bScript,
      `import { until } from ${JSON.stringify(UNTIL_MODULE)};
console.log('noisy-stdout-from-b');
await Bun.write(${JSON.stringify(bStarted)}, Bun.env[${JSON.stringify(WAVE_CONCURRENCY_ENV)}] ?? '');
await until(() => Bun.file(${JSON.stringify(aStarted)}).exists(), 15_000);
`,
    );
    await writeFile(
      path.join(consumer, '.devkit/gate.json'),
      `${JSON.stringify({
        schemaVersion: 1,
        maxConcurrency: 2,
        steps: [
          { name: 'step-a', command: `bun ${aScript}`, wave: 1 },
          { name: 'step-b', command: `bun ${bScript}`, wave: 1 },
        ],
      })}\n`,
    );
    await writeFile(
      path.join(consumer, '.devkit/dependencies.json'),
      `${JSON.stringify({
        schemaVersion: 6,
        release: signedTestRecord(origin, {
          version: '1.2.3',
          archiveName: archive,
          archiveBytes: 'artifact',
        }),
        archive: `.devkit/archives/${archive}`,
        packageFiles: ['package.json'],
      })}\n`,
    );
    await git(consumer, 'init', '-q', '-b', 'main');
    await git(consumer, 'config', 'user.email', 't@example.invalid');
    await git(consumer, 'config', 'user.name', 'T');
    await git(consumer, 'add', '.');
    await commit(consumer, 'fixture');

    const ran = await runProcess(['bun', VERIFY_CLI, '--gate', consumer], consumer, {
      environmentWith: { DEVKIT_NODE_ROOT: nodeRoot },
    });
    expect(ran.exitCode, ran.stderr).toBe(0);
    const parsed = JSON.parse(ran.stdout);
    expect(parsed.gates).toBe('executed');
    expect(ran.stderr).toContain('[step-a] noisy-stdout-from-a');
    expect(ran.stderr).toContain('[step-b] noisy-stdout-from-b');
    expect(await readFile(aStarted, 'utf8')).toBe('2');
    expect(await readFile(bStarted, 'utf8')).toBe('2');
  }, 60_000);

  test('detects chmod +x during a steps run as gate-source-changed-during-run', async () => {
    const value = await accountabilityConsumer();
    await mkdir(path.join(value.root, 'packages/a'), { recursive: true });
    await writeFile(path.join(value.root, 'packages/a/run.sh'), '#!/bin/sh\necho ok\n');
    await writeFile(
      value.declarationPath,
      `${JSON.stringify({
        schemaVersion: 1,
        steps: [
          {
            name: 'pkg-a',
            command: 'chmod +x packages/a/run.sh',
            wave: 1,
            inputs: ['packages/a/**'],
          },
        ],
      })}\n`,
    );
    await expect(
      verifySelf({ root: value.root, publicKeyPem: value.publicKeyPem }),
    ).rejects.toThrow('gate-source-changed-during-run');
    expect(await readGateAttestation(value.attestationPath)).toBeNull();
  }, 30_000);
});

describe('component-scoped step reuse in verifySelf', () => {
  test('reuses unchanged package steps, invalidates on sharedInputs/unclassified/chmod, and rejects tampered stepResults', async () => {
    const counters = await tempRoot('step-reuse-counters-');
    const progressRoot = path.join(counters, 'progress');
    const countA = path.join(counters, 'a');
    const countB = path.join(counters, 'b');
    const countWhole = path.join(counters, 'whole');

    const value = await accountabilityConsumer();
    await mkdir(path.join(value.root, 'packages/shared'), { recursive: true });
    await mkdir(path.join(value.root, 'packages/a'), { recursive: true });
    await mkdir(path.join(value.root, 'packages/b'), { recursive: true });
    await writeFile(
      path.join(value.root, 'packages/shared/util.ts'),
      'console.log("s", 1);\n',
    );
    await writeFile(
      path.join(value.root, 'packages/a/index.ts'),
      'console.log("a", 1);\n',
    );
    await writeFile(path.join(value.root, 'packages/a/run.sh'), '#!/bin/sh\necho a\n');
    await writeFile(
      path.join(value.root, 'packages/b/index.ts'),
      'console.log("b", 1);\n',
    );
    await writeFile(
      value.declarationPath,
      `${JSON.stringify({
        schemaVersion: 1,
        maxConcurrency: 2,
        sharedInputs: ['package.json', '.gitignore', 'packages/shared/**'],
        steps: [
          {
            name: 'pkg-a',
            command: countingCheck(countA),
            wave: 1,
            inputs: ['packages/a/**'],
          },
          {
            name: 'pkg-b',
            command: countingCheck(countB),
            wave: 1,
            inputs: ['packages/b/**'],
          },
          { name: 'meta', command: countingCheck(countWhole), wave: 2 },
        ],
        impact: { excludedPaths: ['docs/**'] },
        attestationPath: '.devkit/gates.json',
      })}\n`,
    );

    const run = () =>
      verifySelf({
        root: value.root,
        publicKeyPem: value.publicKeyPem,
        environment: isolatedProgressEnv(progressRoot),
      });

    /* Run 1: cold run executes all 3 steps. */
    expect((await run()).gates).toBe('executed');
    expect([
      await runCount(countA),
      await runCount(countB),
      await runCount(countWhole),
    ]).toEqual([1, 1, 1]);
    const att1 = await readGateAttestation(value.attestationPath);
    expect(att1?.stepResults?.map((s) => [s.name, s.status])).toEqual([
      ['pkg-a', 'executed'],
      ['pkg-b', 'executed'],
      ['meta', 'executed'],
    ]);

    /* Edit package A only -> pkg-a and whole-tree meta re-run; pkg-b is REUSED (skipped in run-progress). */
    await writeFile(
      path.join(value.root, 'packages/a/index.ts'),
      'console.log("a", 2);\n',
    );
    const run2 = await run();
    expect(run2.gates).toBe('executed');
    expect([
      await runCount(countA),
      await runCount(countB),
      await runCount(countWhole),
    ]).toEqual([2, 1, 2]);
    const att2 = await readGateAttestation(value.attestationPath);
    expect(att2?.stepResults?.map((s) => [s.name, s.status])).toEqual([
      ['pkg-a', 'executed'],
      ['pkg-b', 'reused'],
      ['meta', 'executed'],
    ]);
    const progressRuns = (await readRunProgressFiles(progressRoot)).sort((x, y) =>
      x.startedAt.localeCompare(y.startedAt),
    );
    const secondRunProgress = progressRuns.at(-1);
    expect(secondRunProgress?.steps.map((s) => [s.name, s.status])).toEqual([
      ['pkg-a', 'passed'],
      ['pkg-b', 'skipped'],
      ['meta', 'passed'],
    ]);

    /* Edit sharedInputs -> all steps re-run. */
    await writeFile(
      path.join(value.root, 'packages/shared/util.ts'),
      'console.log("s", 2);\n',
    );
    expect((await run()).gates).toBe('executed');
    expect([
      await runCount(countA),
      await runCount(countB),
      await runCount(countWhole),
    ]).toEqual([3, 2, 3]);

    /* Fail-closed: adding an unclassified file shifts stepDigest for ALL steps (whole-tree does not swallow unclassified). */
    await writeFile(path.join(value.root, 'unclassified.toml'), 'key = 1\n');
    expect((await run()).gates).toBe('executed');
    expect([
      await runCount(countA),
      await runCount(countB),
      await runCount(countWhole),
    ]).toEqual([4, 3, 4]);

    /* chmod +x shifts stepDigest for pkg-a & meta while reusing pkg-b, and reusedGateBeforePlace returns needs-run. */
    await chmod(path.join(value.root, 'packages/a/run.sh'), 0o755);
    expect(
      await reusedGateBeforePlace({ root: value.root, publicKeyPem: value.publicKeyPem }),
    ).toMatchObject({ gates: 'needs-run' });
    expect((await run()).gates).toBe('executed');
    expect([
      await runCount(countA),
      await runCount(countB),
      await runCount(countWhole),
    ]).toEqual([5, 3, 5]);

    /* Excluded docs change -> full reuse via reusedGateBeforePlace and verifySelf. */
    await mkdir(path.join(value.root, 'docs'), { recursive: true });
    await writeFile(path.join(value.root, 'docs/note.md'), 'hello\n');
    expect(
      await reusedGateBeforePlace({ root: value.root, publicKeyPem: value.publicKeyPem }),
    ).toMatchObject({ gates: 'reused' });
    expect((await run()).gates).toBe('reused');
    expect([
      await runCount(countA),
      await runCount(countB),
      await runCount(countWhole),
    ]).toEqual([5, 3, 5]);

    /* Tampering with stepResults is refused by attestationDigest check. */
    const raw = JSON.parse(await readFile(value.attestationPath, 'utf8'));
    raw.stepResults[0].qualityWitnessed = true;
    await writeFile(value.attestationPath, `${JSON.stringify(raw, null, 2)}\n`);
    await expect(readGateAttestation(value.attestationPath)).rejects.toThrow(
      'Gate attestation digest mismatch',
    );
  }, 60_000);
});

describe('QualityWitness attribution, soundness and candidateGateProof under step reuse', () => {
  test('attributes QualityWitness via DEVKIT_GATE_STEP_TOKEN in parallel wave, carries witness safely on disjoint edit, and passes candidateGateProof', async () => {
    const counters = await tempRoot('witness-carry-');
    const countQ = path.join(counters, 'q');
    const countB = path.join(counters, 'b');

    const value = await accountabilityConsumer();
    await setupQualityFixture(value.root, ['src']);
    await mkdir(path.join(value.root, 'tools'), { recursive: true });
    await writeFile(path.join(value.root, 'tools/helper.txt'), 'v1\n');
    await writeFile(
      value.declarationPath,
      `${JSON.stringify({
        schemaVersion: 1,
        maxConcurrency: 2,
        sharedInputs: ['package.json', '.gitignore', 'tsconfig.json'],
        steps: [
          {
            name: 'quality',
            command: `${QUALITY} && ${countingCheck(countQ)}`,
            wave: 1,
            inputs: ['src/**', 'biome.json', '.passport.json', '.devkit/plugins/**'],
          },
          {
            name: 'tools-check',
            command: countingCheck(countB),
            wave: 1,
            inputs: ['tools/**'],
          },
        ],
        impact: { excludedPaths: ['docs/**'] },
        attestationPath: '.devkit/gates.json',
      })}\n`,
    );

    /* Run 1: both run in parallel; DEVKIT_GATE_STEP_TOKEN attributes witness strictly to quality. */
    await verifySelf({ root: value.root, publicKeyPem: value.publicKeyPem });
    const att1 = await readGateAttestation(value.attestationPath);
    expect(att1?.quality).toMatchObject({
      witnessed: true,
      cwd: await realpath(value.root),
      version: metadata.version,
    });
    expect(att1?.stepResults?.map((s) => [s.name, s.status, s.qualityWitnessed])).toEqual(
      [
        ['quality', 'executed', true],
        ['tools-check', 'executed', false],
      ],
    );

    /* Edit tools/helper.txt (outside rules.scan.roots) -> quality is reused AND witness carries forward. */
    await writeFile(path.join(value.root, 'tools/helper.txt'), 'v2\n');
    await verifySelf({ root: value.root, publicKeyPem: value.publicKeyPem });
    expect([await runCount(countQ), await runCount(countB)]).toEqual([1, 2]);
    const att2 = await readGateAttestation(value.attestationPath);
    expect(att2?.quality).toEqual(att1?.quality);
    expect(att2?.stepResults?.map((s) => [s.name, s.status, s.qualityWitnessed])).toEqual(
      [
        ['quality', 'reused', true],
        ['tools-check', 'executed', false],
      ],
    );

    /* Commit tree -> candidateGateProof proves HEAD using the partial-reuse attestation. */
    await git(value.root, 'add', '-A', '--', '.', ':(exclude).devkit/gates.json*');
    await commit(value.root, 'tree after partial step reuse');
    const proof = await candidateGateProof({
      root: value.root,
      candidate: await git(value.root, 'rev-parse', 'HEAD'),
      devkitVersion: metadata.version,
    });
    expect(proof).toMatchObject({ status: 'proven' });

    /* TypeScript in a folder nobody declared -> quality runs again and refuses the folder. */
    await writeFile(path.join(value.root, 'tools/probe.ts'), 'export const probe = 1;\n');
    await expect(
      verifySelf({ root: value.root, publicKeyPem: value.publicKeyPem }),
    ).rejects.toThrow('quality');
  }, 60_000);

  test('invalidates reuse of a scoped witnessing step when rules.scan.roots, biome.json, .devkit/plugins or .passport.json changes outside step.inputs', async () => {
    const counters = await tempRoot('witness-soundness-');
    const countQ = path.join(counters, 'q');
    const countB = path.join(counters, 'b');

    const value = await accountabilityConsumer();
    await setupQualityFixture(value.root, ['src', 'packages/b']);
    await mkdir(path.join(value.root, '.devkit/plugins'), { recursive: true });
    await writeFile(path.join(value.root, '.devkit/plugins/custom.txt'), 'v1\n');
    /* Deliberately mis-scope quality to only src/** while packages/b is in rules.scan.roots! */
    await writeFile(
      value.declarationPath,
      `${JSON.stringify({
        schemaVersion: 1,
        sharedInputs: ['package.json', '.gitignore', 'tsconfig.json', '.passport.json'],
        steps: [
          {
            name: 'quality',
            command: `${QUALITY} && ${countingCheck(countQ)}`,
            wave: 1,
            inputs: ['src/**'],
          },
          {
            name: 'pkg-b',
            command: countingCheck(countB),
            wave: 2,
            inputs: ['packages/b/**', 'biome.json', '.devkit/plugins/**'],
          },
        ],
        impact: { excludedPaths: ['docs/**'] },
        attestationPath: '.devkit/gates.json',
      })}\n`,
    );

    await verifySelf({ root: value.root, publicKeyPem: value.publicKeyPem });
    expect([await runCount(countQ), await runCount(countB)]).toEqual([1, 1]);

    /* 1. Edit packages/b/index.ts (in rules.scan.roots, outside quality.inputs) -> quality MUST re-run! */
    await writeFile(
      path.join(value.root, 'packages/b/index.ts'),
      'console.log("ok", false);\n',
    );
    await verifySelf({ root: value.root, publicKeyPem: value.publicKeyPem });
    expect([await runCount(countQ), await runCount(countB)]).toEqual([2, 2]);

    /* 2. Edit biome.json (outside quality.inputs) -> quality MUST re-run! */
    await writeFile(
      path.join(value.root, 'biome.json'),
      `${JSON.stringify(
        {
          root: true,
          formatter: { enabled: false },
          linter: { enabled: true },
          files: { includes: ['src/**', 'packages/b/**'] },
        },
        null,
        2,
      )}\n`,
    );
    await verifySelf({ root: value.root, publicKeyPem: value.publicKeyPem });
    expect([await runCount(countQ), await runCount(countB)]).toEqual([3, 3]);

    /* 3. Edit .devkit/plugins/custom.txt (outside quality.inputs) -> quality MUST re-run! */
    await writeFile(path.join(value.root, '.devkit/plugins/custom.txt'), 'v2\n');
    await verifySelf({ root: value.root, publicKeyPem: value.publicKeyPem });
    expect([await runCount(countQ), await runCount(countB)]).toEqual([4, 4]);

    /* 4. Direct planStepReuse check: .passport.json digest mismatch or devkitVersion change invalidates witnessing step. */
    const loaded = await loadSelf(value.root, { publicKeyPem: value.publicKeyPem });
    const prior = await readGateAttestation(value.attestationPath);
    const steps = loaded.gate.steps ?? [];
    const digests = await computeGateStepDigests({
      root: loaded.root,
      steps,
      ...(loaded.gate.sharedInputs === undefined
        ? {}
        : { sharedInputs: loaded.gate.sharedInputs }),
      excludedPaths: excludedFromDigest(loaded),
      excludedPatterns: loaded.gate.impact.excludedPaths,
    });
    const versionMismatch = await planStepReuse({
      root: loaded.root,
      steps,
      ...(loaded.gate.sharedInputs === undefined
        ? {}
        : { sharedInputs: loaded.gate.sharedInputs }),
      prior,
      stepDigests: digests,
      toolIdentity: gateToolIdentity(),
      devkitVersion: '999.0.0',
    });
    expect(versionMismatch.decisions.every((d) => d.status === 'execute')).toBe(true);
    expect(versionMismatch.carriedQuality).toBeNull();

    /* Tamper .passport.json on disk while keeping prior stepDigests object -> passportDigest check invalidates quality. */
    await writeFile(
      path.join(value.root, '.passport.json'),
      `${JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'owner/changed' },
        rules: { noBiomeProfile: 'a fixture', scan: { roots: ['src', 'packages/b'] } },
      })}\n`,
    );
    const passportMismatch = await planStepReuse({
      root: loaded.root,
      steps,
      ...(loaded.gate.sharedInputs === undefined
        ? {}
        : { sharedInputs: loaded.gate.sharedInputs }),
      prior,
      stepDigests: digests,
      toolIdentity: gateToolIdentity(),
      devkitVersion: metadata.version,
    });
    expect(
      passportMismatch.decisions.find((d) => d.step.name === 'quality')?.status,
    ).toBe('execute');
    expect(passportMismatch.carriedQuality).toBeNull();
  }, 90_000);

  test('tokenless witness in a multi-step parallel wave satisfies run quality but marks step qualityWitnessed false; single-step wave attributes it', async () => {
    const value = await accountabilityConsumer();
    await setupQualityFixture(value.root, ['src']);
    const strippedQuality = `env -i PATH="$PATH" HOME="$HOME" DEVKIT_REFUSE_REAL_NODE_ROOT=1 bash -c '${QUALITY}'`;

    /* Multi-step wave without DEVKIT_GATE_STEP_TOKEN -> fail-closed qualityWitnessed: false on all steps. */
    await writeFile(
      value.declarationPath,
      `${JSON.stringify({
        schemaVersion: 1,
        maxConcurrency: 2,
        steps: [
          { name: 'quality', command: strippedQuality, wave: 1 },
          { name: 'peer', command: 'echo peer', wave: 1 },
        ],
      })}\n`,
    );
    await verifySelf({ root: value.root, publicKeyPem: value.publicKeyPem });
    const multi = await readGateAttestation(value.attestationPath);
    expect(multi?.quality.witnessed).toBe(true);
    expect(multi?.stepResults?.map((s) => [s.name, s.qualityWitnessed])).toEqual([
      ['quality', false],
      ['peer', false],
    ]);

    /* Single-step wave without DEVKIT_GATE_STEP_TOKEN -> attributed to that single step. */
    await writeFile(
      value.declarationPath,
      `${JSON.stringify({
        schemaVersion: 1,
        steps: [
          { name: 'quality', command: strippedQuality, wave: 1 },
          { name: 'peer', command: 'echo peer', wave: 2 },
        ],
      })}\n`,
    );
    await verifySelf({ root: value.root, publicKeyPem: value.publicKeyPem });
    const single = await readGateAttestation(value.attestationPath);
    expect(single?.quality.witnessed).toBe(true);
    expect(single?.stepResults?.map((s) => [s.name, s.qualityWitnessed])).toEqual([
      ['quality', true],
      ['peer', false],
    ]);
  }, 60_000);

  test('planStepReuse refuses inputDigest/gateDigest mismatch, toolIdentity drift, biome.jsonc change, and deleting the last file under a brace glob', async () => {
    const value = await accountabilityConsumer();
    await setupQualityFixture(
      value.root,
      ['packages/b'],
      [{ path: 'packages/a', reason: 'only the reuse of its step is judged here' }],
    );
    await mkdir(path.join(value.root, 'packages/a'), { recursive: true });
    await mkdir(path.join(value.root, 'packages/b'), { recursive: true });
    await writeFile(path.join(value.root, 'packages/a/a.ts'), 'console.log("a", 1);\n');
    await writeFile(path.join(value.root, 'packages/b/b.ts'), 'console.log("b", 1);\n');
    await writeFile(
      value.declarationPath,
      `${JSON.stringify({
        schemaVersion: 1,
        steps: [
          {
            name: 'quality',
            command: QUALITY,
            wave: 1,
            inputs: ['biome.json', 'packages/a/**'],
          },
          {
            name: 'other',
            command: 'echo other',
            wave: 1,
            inputs: ['packages/{a,b}/**/*.ts'],
          },
        ],
      })}\n`,
    );
    await verifySelf({ root: value.root, publicKeyPem: value.publicKeyPem });
    const prior = await readGateAttestation(value.attestationPath);
    expect(prior).not.toBeNull();
    if (prior === null) throw new Error('expected prior attestation');
    const loadedSteps = [
      {
        name: 'quality',
        command: QUALITY,
        wave: 1,
        inputs: ['biome.json', 'packages/a/**'],
      },
      {
        name: 'other',
        command: 'echo other',
        wave: 1,
        inputs: ['packages/{a,b}/**/*.ts'],
      },
    ];
    const digestsBefore = await computeGateStepDigests({
      root: value.root,
      steps: loadedSteps,
      excludedPaths: ['.devkit/gates.json'],
      excludedPatterns: [],
    });

    const digestDrift = await planStepReuse({
      root: value.root,
      steps: loadedSteps,
      prior: { ...prior, inputDigest: '0'.repeat(64) },
      stepDigests: digestsBefore,
      toolIdentity: prior.toolIdentity,
      devkitVersion: prior.stepResults?.[0]?.devkitVersion ?? '0.303.0',
    });
    expect(digestDrift.decisions.every((d) => d.status === 'execute')).toBe(true);

    const toolDrift = await planStepReuse({
      root: value.root,
      steps: loadedSteps,
      prior,
      stepDigests: digestsBefore,
      toolIdentity: { ...prior.toolIdentity, version: '9.9.9' },
      devkitVersion: prior.stepResults?.[0]?.devkitVersion ?? '0.303.0',
    });
    expect(toolDrift.decisions.every((d) => d.status === 'execute')).toBe(true);

    /* Delete the last file in packages/b matched by packages/{a,b}/**\/*.ts: quality must invalidate. */
    await rm(path.join(value.root, 'packages/b/b.ts'));
    const digestsAfterDelete = await computeGateStepDigests({
      root: value.root,
      steps: loadedSteps,
      excludedPaths: ['.devkit/gates.json'],
      excludedPatterns: [],
    });
    const afterDelete = await planStepReuse({
      root: value.root,
      steps: loadedSteps,
      prior,
      stepDigests: digestsAfterDelete,
      toolIdentity: prior.toolIdentity,
      devkitVersion: prior.stepResults?.[0]?.devkitVersion ?? '0.303.0',
    });
    expect(afterDelete.decisions.find((d) => d.step.name === 'other')?.status).toBe(
      'execute',
    );
    expect(afterDelete.decisions.find((d) => d.step.name === 'quality')?.status).toBe(
      'execute',
    );
    expect(afterDelete.carriedQuality).toBeNull();

    /* Adding biome.jsonc under another step also invalidates quality. */
    const jsoncSteps = [
      {
        name: 'quality',
        command: QUALITY,
        wave: 1,
        inputs: ['biome.json', 'packages/a/**'],
      },
      { name: 'cfg', command: 'echo cfg', wave: 1, inputs: ['biome.jsonc'] },
    ];
    await writeFile(path.join(value.root, 'biome.jsonc'), '{}\n');
    const jsoncDigests = await computeGateStepDigests({
      root: value.root,
      steps: jsoncSteps,
      excludedPaths: ['.devkit/gates.json'],
      excludedPatterns: [],
    });
    const afterJsonc = await planStepReuse({
      root: value.root,
      steps: jsoncSteps,
      prior,
      stepDigests: jsoncDigests,
      toolIdentity: prior.toolIdentity,
      devkitVersion: prior.stepResults?.[0]?.devkitVersion ?? '0.303.0',
    });
    expect(afterJsonc.decisions.find((d) => d.step.name === 'quality')?.status).toBe(
      'execute',
    );
    expect(afterJsonc.carriedQuality).toBeNull();

    /* Fail closed when devkitVersion is 'unknown', even on unwitnessed steps whose prior also recorded 'unknown'. */
    const unknownPrior: GateAttestation = {
      ...prior,
      quality: { witnessed: false },
      ...(prior.stepResults === undefined
        ? {}
        : {
            stepResults: prior.stepResults.map((entry) => ({
              ...entry,
              devkitVersion: 'unknown',
              qualityWitnessed: false,
            })),
          }),
    };
    const unknownVersionPlan = await planStepReuse({
      root: value.root,
      steps: loadedSteps,
      prior: unknownPrior,
      stepDigests: digestsBefore,
      toolIdentity: prior.toolIdentity,
      devkitVersion: 'unknown',
    });
    expect(unknownVersionPlan.decisions.every((d) => d.status === 'execute')).toBe(true);
    expect(unknownVersionPlan.carriedQuality).toBeNull();
  }, 60_000);
});
