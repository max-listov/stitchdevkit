import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import {
  describeRunQueueScripts,
  inspectRunQueueScripts,
} from '../src/doctor-run-queue.ts';

const tempRoot = temporaryRoots();

describe('devkit doctor --run-queue audit', () => {
  test('passes projects whose heavy scripts enter the node queue or invoke self-admitting runners', async () => {
    const cleanRoot = await tempRoot('doctor-queue-clean-');
    await writeFile(
      path.join(cleanRoot, 'package.json'),
      JSON.stringify({
        name: 'clean-app',
        scripts: {
          check: 'devkit run --label clean-check -- bun --filter "*" check',
          test: 'devkit run --label clean-test -- bun test',
          'build:apps': 'devkit run --label clean-build -- bun build',
          build: 'bun run build:apps',
          gate: 'bun scripts/release/runner.ts gate',
          'release:prepare': 'echo prepared',
          'release:check':
            'bun run release:prepare && bun scripts/release/runner.ts check',
          'devkit:verify': 'devkit-verify --gate .',
          'format:check': 'biome format .',
        },
      }),
    );

    const audit = await inspectRunQueueScripts([cleanRoot]);
    expect(audit.schema).toBe('run-queue-scripts/v1');
    expect(audit.projects).toHaveLength(1);
    expect(audit.projects[0]?.status).toBe('examined');
    expect(audit.projects[0]?.findings).toEqual([]);
    expect(describeRunQueueScripts(audit)).toContain(
      'heavy scripts enter the node run queue',
    );
  });

  /* A project that keeps only its declaration runs the generated runner through devkit release, which takes the place itself. */
  test('passes devkit release check and gate as self-admitting, and still catches a bare suite beside them', async () => {
    const root = await tempRoot('doctor-queue-declaration-');
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({
        name: 'declaration-app',
        scripts: {
          gate: 'devkit-release gate',
          'release:check': 'devkit release check',
          check: 'node_modules/.bin/devkit-release check',
          test: 'bun test',
        },
      }),
    );
    const audit = await inspectRunQueueScripts([root]);
    expect(
      audit.projects[0]?.findings.map((finding) => [finding.script, finding.reason]),
    ).toEqual([['test', 'unwrapped-heavy-script']]);
  });

  test('catches --observe-only bypasses, unwrapped heavy scripts and unavailable roots', async () => {
    const leakyRoot = await tempRoot('doctor-queue-leaky-');
    const missingRoot = path.join(leakyRoot, 'does-not-exist');
    await writeFile(
      path.join(leakyRoot, 'package.json'),
      JSON.stringify({
        name: 'leaky-app',
        scripts: {
          gate: 'devkit-run --label leaky-gate --observe-only -- bun scripts/release/runner.ts gate',
          test: 'bun test',
          verify: 'bun scripts/verify.ts',
          check: 'devkit run --label leaky-check -- tsc --noEmit',
        },
      }),
    );

    const audit = await inspectRunQueueScripts([leakyRoot, missingRoot]);
    const leaky = audit.projects.find((entry) => entry.root === path.resolve(leakyRoot));
    const missing = audit.projects.find(
      (entry) => entry.root === path.resolve(missingRoot),
    );
    expect(leaky?.status).toBe('examined');
    expect(leaky?.findings.map((finding) => [finding.script, finding.reason])).toEqual([
      ['gate', 'bypass-observe-only'],
      ['test', 'unwrapped-heavy-script'],
      ['verify', 'unwrapped-heavy-script'],
    ]);
    expect(missing?.status).toBe('unavailable');

    const cli = await runProcess(
      [
        process.execPath,
        path.resolve(import.meta.dir, '../src/doctor-cli.ts'),
        '--run-queue',
        leakyRoot,
        '--json',
      ],
      leakyRoot,
    );
    expect(cli.exitCode).toBe(1);
    expect(JSON.parse(cli.stdout)).toMatchObject({
      schema: 'run-queue-scripts/v1',
      projects: [{ packageName: 'leaky-app', status: 'examined' }],
    });
  });

  test('flags redundant or contradictory --project flags when .passport.json already declares the project', async () => {
    const passportRoot = await tempRoot('doctor-queue-passport-');
    await writeFile(
      path.join(passportRoot, '.passport.json'),
      JSON.stringify({
        schemaVersion: 1,
        identity: {
          repositoryId: 'example/voice-app',
          project: 'voice-app',
          policy: 'own-private',
        },
      }),
    );
    await writeFile(
      path.join(passportRoot, 'package.json'),
      JSON.stringify({
        name: 'voice-app',
        scripts: {
          check: 'devkit run --label voice-check --kind quality -- tsc --noEmit',
          test: 'devkit run --label voice-test --project voice-app --kind test -- bun test',
          build:
            'devkit run --label voice-build --project other-app --kind build -- bun build',
          'child-flag':
            'devkit-run --label voice-child --kind verify -- bun scripts/run.ts --project voice-app',
        },
      }),
    );

    const audit = await inspectRunQueueScripts([passportRoot]);
    const report = audit.projects[0];
    expect(report?.status).toBe('examined');
    expect(report?.findings.map((finding) => [finding.script, finding.reason])).toEqual([
      ['build', 'project-passport-mismatch'],
      ['test', 'redundant-project-flag'],
    ]);

    const standaloneRoot = await tempRoot('doctor-queue-no-passport-');
    await writeFile(
      path.join(standaloneRoot, 'package.json'),
      JSON.stringify({
        name: 'standalone-app',
        scripts: {
          test: 'devkit run --label standalone-test --project standalone-app --kind test -- bun test',
        },
      }),
    );
    const standaloneAudit = await inspectRunQueueScripts([standaloneRoot]);
    expect(standaloneAudit.projects[0]?.findings).toEqual([]);
  });

  test('advises --plan for compound sh -c chains inside devkit run without failing exit code', async () => {
    const chainRoot = await tempRoot('doctor-queue-chain-');
    await writeFile(
      path.join(chainRoot, 'package.json'),
      JSON.stringify({
        name: 'chain-app',
        scripts: {
          check:
            "devkit-run --label chain-check --kind quality -- sh -c 'bun run lint && bun run typecheck'",
          verify:
            'devkit run --label chain-verify --kind verify -- bash -ec "bun run a; bun run b"',
          planned:
            'devkit run --label chain-plan --kind gate --plan .devkit/gate-plan.json',
          single: "devkit-run --label chain-single --kind test -- sh -c 'bun test'",
          test: 'devkit run --label chain-test --kind test -- bun test',
        },
      }),
    );

    const audit = await inspectRunQueueScripts([chainRoot]);
    const report = audit.projects[0];
    expect(report?.status).toBe('examined');
    expect(
      report?.findings.map((finding) => [
        finding.script,
        finding.reason,
        finding.severity,
      ]),
    ).toEqual([
      ['check', 'compound-shell-without-plan', 'warning'],
      ['verify', 'compound-shell-without-plan', 'warning'],
    ]);
    const rendered = describeRunQueueScripts(audit);
    expect(rendered).toContain('2 advisory');
    expect(rendered).toContain('! check [compound-shell-without-plan]');
    expect(rendered).toContain('--plan <file.json>');

    const cli = await runProcess(
      [
        process.execPath,
        path.resolve(import.meta.dir, '../src/doctor-cli.ts'),
        '--run-queue',
        chainRoot,
      ],
      chainRoot,
    );
    expect(cli.exitCode).toBe(0);
    expect(cli.stdout).toContain('[compound-shell-without-plan]');
  });

  test('catches uncovered heavy steps in mixed chains, subshells and brace groups while allowing wrapped chains and benign plumbing', async () => {
    const mixedRoot = await tempRoot('doctor-queue-mixed-');
    await writeFile(
      path.join(mixedRoot, 'package.json'),
      JSON.stringify({
        name: 'mixed-app',
        scripts: {
          build: 'devkit run --label mixed-build -- bun build && bun test',
          check: 'devkit run --label mixed-check -- bun build; tsc --noEmit',
          verify:
            'devkit run --label mixed-verify -- bun build && (cd web && vitest run)',
          gate: '{ devkit run --label mixed-gate -- bun build; bun test; }',
          'test:backend':
            'devkit run --label ok-1 -- bun build && devkit run --label ok-2 -- bun test',
          'test:frontend':
            'rm -rf dist && NODE_ENV=test env CI=1 bun --no-env-file ./node_modules/.bin/devkit-run --label ok-3 -- bun test 2>&1 | tee test.log',
          'gate:database': 'bunx devkit run --label ok-db -- bun test && echo done',
          'helper:clean': 'rm -rf dist',
          'helper:heavy': 'bun test',
          quality: 'bun run helper:clean && devkit-run --label ok-q -- bun build',
          'verify:fast': 'bun run helper:heavy && devkit-run --label bad-q -- bun build',
          'test:database':
            'bun run test:unit && devkit-run --label bad-undef -- bun build',
        },
      }),
    );

    const audit = await inspectRunQueueScripts([mixedRoot]);
    const report = audit.projects[0];
    expect(report?.status).toBe('examined');
    const byScript = new Map(
      (report?.findings ?? []).map((finding) => [finding.script, finding]),
    );
    expect([...byScript.keys()].sort()).toEqual([
      'build',
      'check',
      'gate',
      'test:database',
      'verify',
      'verify:fast',
    ]);
    expect(byScript.get('build')?.reason).toBe('unwrapped-heavy-script');
    expect(byScript.get('build')?.hint).toContain('bun test');
    expect(byScript.get('check')?.hint).toContain('tsc --noEmit');
    expect(byScript.get('verify')?.hint).toContain('vitest run');
    expect(byScript.get('gate')?.hint).toContain('bun test');
    expect(byScript.get('verify:fast')?.hint).toContain('bun run helper:heavy');
    expect(byScript.get('test:database')?.hint).toContain('bun run test:unit');
  });

  test('takes a wait for no bypass, and work under a wait for one', async () => {
    const root = await tempRoot('doctor-queue-wait-');
    const wait = 'devkit run --label ci --kind wait --deadline 900 --';
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({
        scripts: {
          'release:check': `${wait} gh run watch 1`,
          'await:ci': `${wait} sh -c 'until gh run view 1; do sleep 5; done'`,
          verify: `${wait} gh run watch 1 && devkit run --label v --kind verify -- bun test`,
          test: `${wait} bun test`,
          'await:tests': `${wait} sh -c 'cd app && bun run test'`,
        },
      }),
    );
    const audit = await inspectRunQueueScripts([root]);
    expect(
      audit.projects[0]?.findings.map((finding) => [finding.script, finding.reason]),
    ).toEqual([
      ['await:tests', 'bypass-wait'],
      ['test', 'bypass-wait'],
    ]);
  });

  test('checks --observe-only, --project and --plan strictly per devkit run wrapper step before --', async () => {
    const flagRoot = await tempRoot('doctor-queue-flags-');
    await writeFile(
      path.join(flagRoot, '.passport.json'),
      JSON.stringify({
        schemaVersion: 1,
        identity: {
          repositoryId: 'example/flag-app',
          project: 'flag-app',
          policy: 'own-private',
        },
      }),
    );
    await writeFile(
      path.join(flagRoot, 'package.json'),
      JSON.stringify({
        name: 'flag-app',
        scripts: {
          test: 'devkit run --label flag-test -- bun test --observe-only',
          check: 'devkit run --observe-only --label flag-check -- bun test',
          build: 'devkit run --observe-only --label flag-build -- bun build && bun test',
          verify:
            'devkit run --label v1 -- bun build && devkit run --label v2 --project flag-app -- bun test',
          gate: "devkit-run --label g1 -- bun build && devkit-run --label g2 -- sh -c 'bun run a && bun run b'",
        },
      }),
    );

    const audit = await inspectRunQueueScripts([flagRoot]);
    const report = audit.projects[0];
    expect(report?.status).toBe('examined');
    expect(report?.findings.map((finding) => [finding.script, finding.reason])).toEqual([
      ['build', 'bypass-observe-only'],
      ['build', 'unwrapped-heavy-script'],
      ['check', 'bypass-observe-only'],
      ['gate', 'compound-shell-without-plan'],
      ['verify', 'redundant-project-flag'],
    ]);
    const buildUncovered = report?.findings.find(
      (finding) =>
        finding.script === 'build' && finding.reason === 'unwrapped-heavy-script',
    );
    expect(buildUncovered?.hint).toContain('bun test');
  });

  test('flags unwrapped bun run file paths including non-JS scripts in mixed chains', async () => {
    const scriptRoot = await tempRoot('doctor-queue-script-file-');
    await writeFile(
      path.join(scriptRoot, 'package.json'),
      JSON.stringify({
        name: 'script-file-app',
        scripts: {
          build: 'devkit-run --label b1 -- bun build && bun run scripts/build.sh',
          test: 'devkit-run --label t1 -- bun test && bun run scripts/run-e2e',
        },
      }),
    );

    const audit = await inspectRunQueueScripts([scriptRoot]);
    const report = audit.projects[0];
    expect(report?.status).toBe('examined');
    expect(report?.findings.map((finding) => [finding.script, finding.reason])).toEqual([
      ['build', 'unwrapped-heavy-script'],
      ['test', 'unwrapped-heavy-script'],
    ]);
    expect(report?.findings[0]?.hint).toContain('bun run scripts/build.sh');
    expect(report?.findings[1]?.hint).toContain('bun run scripts/run-e2e');
  });

  test('classifies bun run local bins with the same rule as direct commands and bunx', async () => {
    const binRoot = await tempRoot('doctor-queue-local-bin-');
    await writeFile(
      path.join(binRoot, 'package.json'),
      JSON.stringify({
        name: 'local-bin-app',
        scripts: {
          'helper:light': 'echo ok',
          check:
            'devkit run --label local-build --kind quality -- bun build && bun run tsc --noEmit',
          verify:
            'devkit run --label local-build --kind quality -- bun build && devkit run --label local-tsc --kind quality -- bun run tsc --noEmit',
          quality:
            'devkit run --label local-q --kind quality -- bun build && bun run helper:light',
          build: 'bun run devkit-run --label wrapped-bin -- bun build',
          'test:backend': 'devkit run --label tb -- bun test && bun run echo done',
          'test:frontend':
            'devkit run --label tf -- bun test && bun run custom-checker --strict',
          'gate:database': 'devkit run --label gd -- bun test && bunx tsc --noEmit',
          'gate:tests': 'devkit run --label gt -- bun test && bun x tsc --noEmit',
        },
      }),
    );

    const audit = await inspectRunQueueScripts([binRoot]);
    const report = audit.projects[0];
    expect(report?.status).toBe('examined');
    const byScript = new Map(
      (report?.findings ?? []).map((finding) => [finding.script, finding]),
    );
    expect([...byScript.keys()].sort()).toEqual([
      'check',
      'gate:database',
      'gate:tests',
      'test:frontend',
    ]);
    expect(byScript.get('check')?.reason).toBe('unwrapped-heavy-script');
    expect(byScript.get('check')?.hint).toContain('bun run tsc --noEmit');
    expect(byScript.get('test:frontend')?.reason).toBe('unwrapped-heavy-script');
    expect(byScript.get('test:frontend')?.hint).toContain(
      'bun run custom-checker --strict',
    );
    expect(byScript.get('gate:database')?.hint).toContain('bunx tsc --noEmit');
    expect(byScript.get('gate:tests')?.hint).toContain('bun x tsc --noEmit');
  });
});
