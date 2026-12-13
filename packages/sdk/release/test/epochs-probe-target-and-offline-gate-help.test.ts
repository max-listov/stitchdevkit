import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { suggestNextCommand } from '../src/cli/errors.ts';
import { readEpochProbeContext, runEpochProbe } from '../src/epochs/probe.ts';
import { runEpochCli } from '../src/epochs/repo-cli.ts';
import { defineManagedApplicationRelease } from '../src/managed-application/managed-application-release.ts';
import {
  COMPONENT_SELECTION_NEXT_COMMANDS,
  ComponentSelectionRefusal,
  ComponentSelectionRefusalReasonSchema,
} from '../src/plan/component-selection.ts';
import { runReleaseProjectCommand } from '../src/release/project-command.ts';
import { releaseCommandHalf } from '../src/release/project-command-half.ts';
import { createEpochHost } from './epochs-host-fixture.ts';
import {
  inProcessTransport,
  stagedNodeEnvironment,
  stagedProject,
} from './epochs-node-fixture.ts';
import {
  CLOSED_JOURNALS,
  createEpochProject,
  stageFixtureEpoch,
  TEST_TEMPLATE,
} from './epochs-project-fixture.ts';

const tempRoot = temporaryRoots();
const CLEAN_EXIT_CODE = 0;

afterEach(() => {
  process.exitCode = CLEAN_EXIT_CODE;
});

function minimalManagedRelease() {
  return defineManagedApplicationRelease({
    observation: { deploymentId: 'primary', environment: 'production' },
    application: {
      id: 'offline-sample',
      entrypoint: 'dist/index.js',
      inputs: ['src/**', 'package.json'],
      outputs: ['dist'],
      scripts: { check: 'check', test: 'test', build: 'build' },
      runtime: {
        unit: 'offline-sample.service',
        launcher: '/usr/local/bin/bun',
        user: 'sample',
        group: 'sample',
        probe: { kind: 'application-state', timeoutMs: 5_000 },
      },
      resourceBudget: { memoryMb: 256, cpuPercent: 100 },
    },
    project: {
      branch: 'main',
      stateDirectories: ['logs', 'runtime'],
      runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
    },
  });
}

describe('epochs probe bound node facts', () => {
  test('epoch context passes bound sshHost, runtimeRoot and environmentFile alongside window bounds to epochs.probe', async () => {
    const { project, environment } = await stageFixtureEpoch();
    const capturedFile = path.join(project.root, 'probe-env.json');
    await mkdir(path.join(project.root, 'scripts'), { recursive: true });
    await writeFile(
      path.join(project.root, 'scripts/epoch-probe.ts'),
      [
        `await Bun.write(${JSON.stringify(capturedFile)}, JSON.stringify({`,
        '  sshHost: Bun.env.EPOCH_SSH_HOST ?? null,',
        '  runtimeRoot: Bun.env.EPOCH_RUNTIME_ROOT ?? null,',
        '  environmentFile: Bun.env.EPOCH_ENVIRONMENT_FILE ?? null,',
        '  windowFrom: Bun.env.EPOCH_WINDOW_FROM ?? null,',
        '  windowTo: Bun.env.EPOCH_WINDOW_TO ?? null,',
        '}));',
        'console.log(JSON.stringify({ metrics: [{ name: "records_ok", value: 1, unit: "count" }] }));',
        '',
      ].join('\n'),
    );

    const stdout: string[] = [];
    const stderr: string[] = [];
    const exitCode = await runEpochCli({
      project: {
        ...stagedProject,
        sshHost: 'bound-node.example',
        runtimeRoot: '/srv/apps/example-prod',
        environmentFile: '/etc/example/prod.env',
        epochs: { probe: 'scripts/epoch-probe.ts' },
      },
      projectRoot: project.root,
      args: ['context', '--json'],
      transport: inProcessTransport(environment),
      write: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
    });

    expect(stderr).toEqual([]);
    expect(exitCode).toBe(0);
    const captured = JSON.parse(await Bun.file(capturedFile).text());
    expect(captured.sshHost).toBe('bound-node.example');
    expect(captured.runtimeRoot).toBe('/srv/apps/example-prod');
    expect(captured.environmentFile).toBe('/etc/example/prod.env');
    expect(typeof captured.windowFrom).toBe('string');
    expect(typeof captured.windowTo).toBe('string');
  });

  test('runEpochProbe passes target node facts directly and omits unset ones', async () => {
    const root = await tempRoot('epoch-probe-direct-');
    const capturedFile = path.join(root, 'direct-env.json');
    await writeFile(
      path.join(root, 'probe.ts'),
      [
        `await Bun.write(${JSON.stringify(capturedFile)}, JSON.stringify({`,
        '  sshHost: Bun.env.EPOCH_SSH_HOST ?? null,',
        '  runtimeRoot: Bun.env.EPOCH_RUNTIME_ROOT ?? null,',
        '  environmentFile: Bun.env.EPOCH_ENVIRONMENT_FILE ?? null,',
        '}));',
        'console.log(JSON.stringify({ metrics: [{ name: "ping", value: 1, unit: "ok" }] }));',
        '',
      ].join('\n'),
    );

    const outcome = await runEpochProbe({
      script: 'probe.ts',
      projectRoot: root,
      target: {
        sshHost: 'target.example',
        runtimeRoot: '/srv/target',
      },
    });
    expect(outcome).toEqual({
      status: 'ok',
      metrics: [{ name: 'ping', value: 1, unit: 'ok' }],
    });
    expect(JSON.parse(await Bun.file(capturedFile).text())).toEqual({
      sshHost: 'target.example',
      runtimeRoot: '/srv/target',
      environmentFile: null,
    });
    expect(
      readEpochProbeContext({
        EPOCH_SSH_HOST: 'target.example',
        EPOCH_RUNTIME_ROOT: '/srv/target',
        EPOCH_ENVIRONMENT_FILE: '/etc/target.env',
        EPOCH_WINDOW_FROM: '2026-10-01T00:00:00.000Z',
        EPOCH_WINDOW_TO: '2026-10-02T00:00:00.000Z',
      }),
    ).toEqual({
      sshHost: 'target.example',
      runtimeRoot: '/srv/target',
      environmentFile: '/etc/target.env',
      window: {
        from: '2026-10-01T00:00:00.000Z',
        to: '2026-10-02T00:00:00.000Z',
      },
    });
    expect(readEpochProbeContext({})).toEqual({});
  });

  test('epoch open --reset forwards bound sshHost, runtimeRoot and environmentFile to epochs.probe', async () => {
    const node = await createEpochHost();
    const project = await createEpochProject({
      journals: CLOSED_JOURNALS,
      template: TEST_TEMPLATE,
    });
    const environment = stagedNodeEnvironment(node, {
      now: () => new Date('2099-10-05T04:28:36.789Z'),
    });
    const capturedFile = path.join(project.root, 'open-reset-probe-env.json');
    await mkdir(path.join(project.root, 'scripts'), { recursive: true });
    await writeFile(
      path.join(project.root, 'scripts/epoch-probe.ts'),
      [
        `await Bun.write(${JSON.stringify(capturedFile)}, JSON.stringify({`,
        '  sshHost: Bun.env.EPOCH_SSH_HOST ?? null,',
        '  runtimeRoot: Bun.env.EPOCH_RUNTIME_ROOT ?? null,',
        '  environmentFile: Bun.env.EPOCH_ENVIRONMENT_FILE ?? null,',
        '}));',
        'console.log(JSON.stringify({ metrics: [{ name: "ready", value: 1, unit: "ok" }] }));',
        '',
      ].join('\n'),
    );

    const boundProject = {
      ...stagedProject,
      sshHost: 'reset-node.example',
      runtimeRoot: '/srv/apps/reset-prod',
      environmentFile: '/etc/reset/prod.env',
      epochs: { probe: 'scripts/epoch-probe.ts' },
    };
    const previewOut: string[] = [];
    const previewCode = await runEpochCli({
      project: boundProject,
      projectRoot: project.root,
      args: ['open', '--reset'],
      transport: inProcessTransport(environment),
      write: (line) => previewOut.push(line),
    });
    expect(previewCode).toBe(1);
    const digest = /--confirm ([0-9a-f]{64})/.exec(previewOut.join('\n'))?.[1];
    expect(digest).toBeDefined();

    const openErr: string[] = [];
    const openCode = await runEpochCli({
      project: boundProject,
      projectRoot: project.root,
      args: ['open', '--reset', '--confirm', digest ?? ''],
      transport: inProcessTransport(environment),
      write: () => {},
      stderr: (line) => openErr.push(line),
    });
    expect(openErr).toEqual([]);
    expect(openCode).toBe(0);
    expect(JSON.parse(await Bun.file(capturedFile).text())).toEqual({
      sshHost: 'reset-node.example',
      runtimeRoot: '/srv/apps/reset-prod',
      environmentFile: '/etc/reset/prod.env',
    });
  });
});

describe('offline devkit release gate, subcommand --help, and Next: hints', () => {
  test('devkit release gate routes to repository half and executes offline without node binding or SSH', async () => {
    const root = await tempRoot('offline-release-gate-');
    const marker = path.join(root, 'gate-ran.txt');
    await writeFile(
      path.join(root, 'check.ts'),
      `await Bun.write(${JSON.stringify(marker)}, 'checked');\n`,
    );
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({
        name: 'offline-sample',
        private: true,
        packageManager: `bun@${Bun.version}`,
        scripts: {
          check: 'bun check.ts',
          test: 'true',
          build: 'true',
        },
      }),
    );
    await writeFile(path.join(root, 'bun.lock'), '{}\n');
    const managedApplicationRelease = minimalManagedRelease();
    const declaration = { managedApplicationRelease };

    expect(releaseCommandHalf(['gate'], declaration, 'usage')).toBe('repository');

    let asked = false;
    const errors: string[] = [];
    await runReleaseProjectCommand({
      declaration,
      projectRoot: root,
      args: ['gate'],
      node: {
        targetRoot: path.join(root, 'empty-node-root'),
        askNode: async () => {
          asked = true;
          throw new Error('must not contact remote node during devkit release gate');
        },
      },
      writeError: (line) => errors.push(line),
    });

    expect(asked).toBe(false);
    expect(errors).toEqual([]);
    expect(process.exitCode).toBe(0);
    expect(await Bun.file(marker).text()).toBe('checked');
  });

  test('devkit release <subcmd> --help prints help offline before resolving node binding or SSH', async () => {
    const root = await tempRoot('offline-release-help-');
    const managedApplicationRelease = minimalManagedRelease();
    const declaration = { managedApplicationRelease };

    for (const args of [
      ['epoch', '--help'],
      ['epoch', 'status', '--help'],
      ['gate', '--help'],
      ['deploy', '--help'],
      ['bundle', '--help'],
      ['first-host', '--help'],
      ['adopt', '--help'],
      ['bind', '--help'],
    ]) {
      const output: string[] = [];
      const errors: string[] = [];
      let asked = false;
      process.exitCode = 0;
      await runReleaseProjectCommand({
        declaration,
        projectRoot: root,
        args,
        node: {
          targetRoot: path.join(root, 'no-bindings'),
          askNode: async () => {
            asked = true;
            throw new Error(`must not contact remote node for ${args.join(' ')}`);
          },
        },
        write: (line) => output.push(line),
        writeError: (line) => errors.push(line),
      });
      expect(asked).toBe(false);
      expect(errors).toEqual([]);
      expect(process.exitCode).toBe(0);
      expect(output.join('\n')).toMatch(/Usage:/iu);
    }
  });

  test('suggestNextCommand prefixes nested release-only subcommands with devkit release', () => {
    for (const subcommand of [
      'gate',
      'epoch',
      'bundle',
      'adopt',
      'first-host',
      'desktop',
    ]) {
      expect(suggestNextCommand(subcommand, new Error('node-unanswered: offline'))).toBe(
        `devkit release ${subcommand} --help`,
      );
    }
    /* Negative control: top-level commands keep their direct devkit <cmd> --help suggestion. */
    expect(suggestNextCommand('deploy', new Error('deploy-failed: boom'))).toBe(
      'devkit deploy --help',
    );
    expect(suggestNextCommand('explain', new Error('cli-error: bad option'))).toBe(
      'devkit explain --help',
    );
  });

  test('a component selection refusal names the command that resolves it, each reason its own', () => {
    for (const reason of ComponentSelectionRefusalReasonSchema.options) {
      const next = COMPONENT_SELECTION_NEXT_COMMANDS[reason];
      const refusal = new ComponentSelectionRefusal(reason, ['site'], 'detail');
      expect({ reason, next: suggestNextCommand('deploy', refusal) }).toEqual({
        reason,
        next,
      });
      expect(next).not.toContain('--help');
      expect(suggestNextCommand('deploy', new Error(refusal.message))).toBe(next);
    }
    /* Negative control: a reason the list does not hold keeps the command's help. */
    expect(
      suggestNextCommand(
        'deploy',
        new Error('component-selection-refused: invented: detail'),
      ),
    ).toBe('devkit deploy --help');
  });
});
