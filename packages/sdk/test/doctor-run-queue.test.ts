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

describe('devkit-doctor --run-queue audit', () => {
  test('passes projects whose heavy scripts enter the node queue or invoke self-admitting runners', async () => {
    const cleanRoot = await tempRoot('doctor-queue-clean-');
    await writeFile(
      path.join(cleanRoot, 'package.json'),
      JSON.stringify({
        name: 'clean-app',
        scripts: {
          check: 'devkit-run --label clean-check -- bun --filter "*" check',
          test: 'devkit run --label clean-test -- bun test',
          'build:apps': 'devkit-run --label clean-build -- bun build',
          build: 'bun run build:apps',
          gate: 'bun scripts/release/runner.ts gate',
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
          check: 'devkit-run --label leaky-check -- tsc --noEmit',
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
          check: 'devkit-run --label voice-check --kind quality -- tsc --noEmit',
          test: 'devkit-run --label voice-test --project voice-app --kind test -- bun test',
          build:
            'devkit-run --label voice-build --project other-app --kind build -- bun build',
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
          test: 'devkit-run --label standalone-test --project standalone-app --kind test -- bun test',
        },
      }),
    );
    const standaloneAudit = await inspectRunQueueScripts([standaloneRoot]);
    expect(standaloneAudit.projects[0]?.findings).toEqual([]);
  });

  test('advises --plan for compound sh -c chains inside devkit-run without failing exit code', async () => {
    const chainRoot = await tempRoot('doctor-queue-chain-');
    await writeFile(
      path.join(chainRoot, 'package.json'),
      JSON.stringify({
        name: 'chain-app',
        scripts: {
          check:
            "devkit-run --label chain-check --kind quality -- sh -c 'bun run lint && bun run typecheck'",
          verify:
            'devkit-run --label chain-verify --kind verify -- bash -ec "bun run a; bun run b"',
          planned:
            'devkit-run --label chain-plan --kind gate --plan .devkit/gate-plan.json',
          single: "devkit-run --label chain-single --kind test -- sh -c 'bun test'",
          test: 'devkit-run --label chain-test --kind test -- bun test',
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
});
