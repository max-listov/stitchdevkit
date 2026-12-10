import { describe, expect, spyOn, test } from 'bun:test';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess, runProcessBytes } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runReleaseProjectCommand } from '../src/release/project-command.ts';
import { releaseDeployConfigOf } from '../src/release/project-declaration.ts';
import {
  type BoundManagedApplicationReleaseInput,
  boundManagedApplicationRelease,
} from './fixtures/bound-release-project.ts';
import { releaseNodeContext } from './fixtures/release-node-context.ts';

/*
 * Every managed application carried five files beside its declaration — a
 * deploy entry, a bundle entry, a deploy configuration, an adoption entry and a
 * first-host entry — each a line or two handing the declaration to a DevKit
 * function. The runner a project keeps does all of that from the declaration.
 */

const projectRoot = '/work/small-worker';
const tempRoot = temporaryRoots();

const managedInput: BoundManagedApplicationReleaseInput = {
  application: {
    id: 'small-worker',
    entrypoint: 'dist/index.js',
    inputs: ['src/**', 'package.json', 'bun.lock'],
    outputs: ['dist'],
    scripts: { check: 'check', test: 'test', lifecycle: 'lifecycle', build: 'build' },
    resourceLimits: { gates: { memoryMb: 2048 }, builds: { memoryMb: 512 } },
    runtime: {
      runtimeRoot: '/srv/small-worker',
      environmentFile: '/etc/small-worker/env',
      unit: 'small-worker.service',
      launcher: '/usr/local/bin/bun',
      user: 'worker',
      group: 'worker',
      probe: { kind: 'application-state', timeoutMs: 30_000 },
    },
    resourceBudget: { memoryMb: 200, cpuPercent: 100 },
    stateExporter: 'stitchkit-application-snapshot/v1',
  },
  project: {
    productRelease: {
      unit: {
        shippingPaths: ['bun.lock', 'package.json', 'scripts', 'src'],
        versionStrategy: { kind: 'calendar', timeZone: 'UTC' },
      },
    },
    branch: 'main',
    sshHost: 'release-host',
    stateDirectories: ['data', 'logs', 'runtime'],
    runtimeErrorSignals: { errorLog: [], combinedLog: ['"level":"error"'] },
  },
};
const managedApplicationRelease = boundManagedApplicationRelease(managedInput);

describe('a project runs its release from its runner', () => {
  test('managed transition delivery is opt-in and the thin runner derives its exact public declaration', () => {
    expect(
      releaseDeployConfigOf({ managedApplicationRelease }, projectRoot).releaseTransition,
    ).toBeUndefined();
    const release = boundManagedApplicationRelease({
      ...managedInput,
      releaseTransition: {
        stateDirectory: 'runtime/transitions',
        publicSummary: 'commit-subject',
      },
    });
    expect(
      releaseDeployConfigOf({ managedApplicationRelease: release }, projectRoot)
        .releaseTransition,
    ).toEqual({ stateDirectory: 'runtime/transitions', publicSummary: 'commit-subject' });
    const noSummary = boundManagedApplicationRelease({
      ...managedInput,
      releaseTransition: { stateDirectory: 'runtime/transitions' },
    });
    expect(
      releaseDeployConfigOf({ managedApplicationRelease: noSummary }, projectRoot)
        .releaseTransition,
    ).toEqual({ stateDirectory: 'runtime/transitions' });
  });

  test('managed declarations refuse unsafe transition directories and malformed JavaScript input', () => {
    for (const stateDirectory of [
      '/outside',
      '../outside',
      'runtime/../outside',
      'runtime//transitions',
      '',
    ])
      expect(() =>
        boundManagedApplicationRelease({
          ...managedInput,
          releaseTransition: { stateDirectory },
        }),
      ).toThrow('releaseTransition.stateDirectory');
    expect(() =>
      Reflect.apply(boundManagedApplicationRelease, undefined, [
        { ...managedInput, releaseTransition: { publicSummary: 'commit-subject' } },
      ]),
    ).toThrow('stateDirectory is required');
    expect(() =>
      Reflect.apply(boundManagedApplicationRelease, undefined, [
        {
          ...managedInput,
          releaseTransition: {
            stateDirectory: 'runtime/transitions',
            publicSummary: 'private-body',
          },
        },
      ]),
    ).toThrow();
  });

  test('a managed application gets the deploy configuration each project used to copy', () => {
    const config = releaseDeployConfigOf({ managedApplicationRelease }, projectRoot);
    expect(config).toMatchObject({
      projectRoot,
      artifactRoot: path.join(projectRoot, '.release-artifacts'),
      runnerEntrypoint: path.join(projectRoot, 'scripts/release/runner.ts'),
      transport: { default: 'direct' },
    });
    expect(config.project).toBe(managedApplicationRelease.project);
    expect(config.componentGraph).toEqual(managedApplicationRelease.componentGraph);
  });

  test('a declaration that wrote its own deploy configuration keeps it', () => {
    const written = releaseDeployConfigOf({ managedApplicationRelease }, '/elsewhere');
    const kept = releaseDeployConfigOf(
      {
        managedApplicationRelease,
        releaseDeployConfig: { ...written, artifactRoot: '/elsewhere/artifacts' },
      },
      projectRoot,
    );
    expect(kept.artifactRoot).toBe('/elsewhere/artifacts');
    expect(kept.projectRoot).toBe('/elsewhere');
  });

  test('an engine command reaches the engine on the declared project', async () => {
    const lines: string[] = [];
    const log = spyOn(console, 'log').mockImplementation((...data: unknown[]) => {
      lines.push(data.join(' '));
    });
    try {
      await runReleaseProjectCommand({
        declaration: { managedApplicationRelease },
        projectRoot,
        node: await releaseNodeContext({
          projectId: 'small-worker',
          deploymentId: 'primary',
          environment: 'production',
        }),
        args: ['explain'],
      });
    } finally {
      log.mockRestore();
    }
    expect(lines.join('\n')).toContain('small-worker');
    /* The repository half answers without the node: a path the node holds is not in it. */
    expect(lines.join('\n')).not.toContain('/srv/small-worker');
    expect(lines.join('\n')).toContain('"ask": "explain --node"');
  });

  test('a declaration with neither form, or a command it cannot serve, is refused by name', async () => {
    await expect(
      runReleaseProjectCommand({ declaration: {}, projectRoot, args: ['explain'] }),
    ).rejects.toThrow(
      'exports none of managedApplicationRelease, staticSiteRelease and releaseDeployConfig',
    );
    const releaseDeployConfig = releaseDeployConfigOf(
      { managedApplicationRelease },
      projectRoot,
    );
    for (const command of ['adopt', 'first-host']) {
      await expect(
        runReleaseProjectCommand({
          declaration: { releaseDeployConfig },
          projectRoot,
          node: await releaseNodeContext({
            projectId: 'small-worker',
            deploymentId: 'primary',
            environment: 'production',
          }),
          args: [command],
        }),
      ).rejects.toThrow(`${command} needs a managed application`);
    }
  });

  /*
   * An operator learns the commands of a runner from `--help`, and a typing error should cost one
   * line and the usage of the command, not a schema error or a stack of DevKit. The refusals exit 2;
   * asking for help exits 0 and goes to standard output.
   */
  test('help names every command, and a command line it cannot read is answered with its usage', async () => {
    const run = async (args: string[]) => {
      const out: string[] = [];
      const errors: string[] = [];
      const previous = process.exitCode;
      process.exitCode = 0;
      try {
        await runReleaseProjectCommand({
          declaration: { managedApplicationRelease },
          projectRoot,
          node: await releaseNodeContext({
            projectId: 'small-worker',
            deploymentId: 'primary',
            environment: 'production',
          }),
          args,
          write: (line) => out.push(line),
          writeError: (text) => errors.push(text),
        });
        return {
          exitCode: process.exitCode,
          out: out.join('\n'),
          error: errors.join('\n'),
        };
      } finally {
        process.exitCode = previous;
      }
    };

    const help = await run(['--help']);
    expect(help.exitCode).toBe(0);
    expect(help.error).toBe('');
    for (const command of [
      'explain',
      'check',
      'bundle',
      'adopt',
      'first-host',
      'deploy',
      'epoch',
      'gate',
    ])
      expect(help.out).toContain(`  ${command} `);
    expect(help.out).toContain('deploy --rollback <retained SHA>');
    expect(help.out).toContain('deploy verify');

    const bare = await run([]);
    expect(bare.exitCode).toBe(2);
    expect(bare.error).toStartWith(
      'error: name a command\n\nUsage: bun scripts/release/runner.ts',
    );

    const unknown = await run(['deplyo']);
    expect(unknown.exitCode).toBe(2);
    expect(unknown.error).toStartWith('error: unknown command: deplyo\n\nUsage:');
    expect(unknown.error).not.toContain('ZodError');

    const sha = '54acb2dbc35a9a5915b209a7e39db9329f7c8021';
    const positional = await run(['deploy', sha]);
    expect(positional.exitCode).toBe(2);
    expect(positional.error).toStartWith(
      `error: deploy releases the committed HEAD of this checkout and takes no SHA (${sha})`,
    );
    expect(positional.error).toContain('deploy --rollback <SHA>');
    expect(positional.error).toContain('Usage: deploy [options]');

    const option = await run(['deploy', '--nonesuch']);
    expect(option.exitCode).toBe(2);
    expect(option.error).toStartWith(
      'error: Unknown deploy option: --nonesuch\n\nUsage: deploy [options]',
    );

    /* `check` reads its own command line in the engine, so the engine answers its help too. */
    const printed: string[] = [];
    const log = spyOn(console, 'log').mockImplementation((...line: unknown[]) => {
      printed.push(line.join(' '));
    });
    try {
      const checkHelp = await run(['check', '--help']);
      expect(checkHelp.exitCode).toBe(0);
      expect(checkHelp.error).toBe('');
      expect(printed.join('\n')).toStartWith('Usage: check\n');
      expect(printed.join('\n')).toContain(
        'every declared gate and every declared build',
      );
      const checkOption = await run(['check', '--nonesuch']);
      expect(checkOption.exitCode).toBe(2);
      expect(checkOption.error).toStartWith(
        'error: check accepts no options: --nonesuch\n\nUsage: check',
      );
    } finally {
      log.mockRestore();
    }

    /* The control: a failure that is not about the command line still throws, as it did. */
    await expect(
      runReleaseProjectCommand({ declaration: {}, projectRoot, args: ['explain'] }),
    ).rejects.toThrow('exports none of');
  });

  /* What the operator saw was Bun printing an escaped error: the lines of DevKit source and a stack. */
  test('a runner process answers a wrong argument without a stack or a line of DevKit source', async () => {
    const root = await tempRoot('runner-usage-');
    const runner = path.join(root, 'runner.ts');
    const source = (file: string) => JSON.stringify(path.resolve(import.meta.dir, file));
    await writeFile(
      runner,
      [
        `import { runReleaseProjectCommand } from ${source('../src/release/project-command.ts')};`,
        `await runReleaseProjectCommand({ declaration: {}, projectRoot: ${JSON.stringify(root)}, args: Bun.argv.slice(2) });`,
      ].join('\n'),
    );
    const help = await runProcess([process.execPath, runner, '--help'], root);
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain('first-host');
    const bare = await runProcess([process.execPath, runner], root);
    expect(bare.exitCode).toBe(2);
    expect(bare.stderr).toStartWith('error: name a command');
    expect(bare.stderr).not.toMatch(/^\s+at /m);
    expect(bare.stderr).not.toContain('project-command');
  }, 30_000);

  test('machine-captured scalar inspection commands emit pure ASCII lines under FORCE_COLOR=1', async () => {
    /* Negative control: Bun wraps numeric console.log output in ANSI codes under FORCE_COLOR=1. */
    const colored = await runProcessBytes(
      [process.execPath, '-e', 'console.log(60)'],
      process.cwd(),
      { environmentWith: { FORCE_COLOR: '1' } },
    );
    expect(colored.exitCode).toBe(0);
    expect(colored.stdout.includes(0x1b)).toBe(true);

    const root = await realpath(await tempRoot('runner-scalar-project-'));
    /* The scalars are the node's: its profile places the deployment under its apps root. */
    const node = await releaseNodeContext({
      projectId: 'small-worker',
      deploymentId: 'primary',
      environment: 'production',
    });
    const runtimeRoot = path.join(
      await realpath(node.targetRoot),
      'srv/apps/small-worker-primary-production',
    );
    const {
      runtimeRoot: _root,
      environmentFile: _file,
      ...runtime
    } = managedInput.application.runtime;
    const runnerDir = path.join(root, 'scripts', 'release');
    await mkdir(runnerDir, { recursive: true });
    const runner = path.join(runnerDir, 'runner.ts');
    const source = (file: string) => JSON.stringify(path.resolve(import.meta.dir, file));
    const { sshHost: _host, ...project } = managedInput.project;
    const declarationInput = {
      ...managedInput,
      project,
      application: {
        ...managedInput.application,
        runtime,
      },
    };
    const expectedLockWait =
      boundManagedApplicationRelease(declarationInput).project.lockWaitSeconds;
    await writeFile(
      runner,
      [
        `import { defineManagedApplicationRelease } from ${source('../src/managed-application/managed-application-release.ts')};`,
        `import { runReleaseProjectCommand } from ${source('../src/release/project-command.ts')};`,
        `const managedApplicationRelease = defineManagedApplicationRelease(${JSON.stringify(declarationInput)});`,
        `await runReleaseProjectCommand({ declaration: { managedApplicationRelease }, projectRoot: ${JSON.stringify(root)}, node: { targetRoot: ${JSON.stringify(await realpath(node.targetRoot))} }, args: Bun.argv.slice(2) });`,
      ].join('\n'),
    );

    const lockWait = await runProcessBytes(
      [process.execPath, runner, 'lock-wait-seconds'],
      root,
      { environmentWith: { FORCE_COLOR: '1' } },
    );
    expect(new TextDecoder().decode(lockWait.stderr)).toBe('');
    expect(lockWait.exitCode).toBe(0);
    expect(lockWait.stdout.includes(0x1b)).toBe(false);
    const lockWaitText = new TextDecoder().decode(lockWait.stdout);
    expect(lockWaitText).toMatch(/^\d+\n$/);
    expect(lockWaitText).toBe(`${expectedLockWait}\n`);

    const lockFile = await runProcessBytes(
      [process.execPath, runner, 'lock-file'],
      root,
      {
        environmentWith: { FORCE_COLOR: '1' },
      },
    );
    expect(lockFile.exitCode).toBe(0);
    expect(lockFile.stdout.includes(0x1b)).toBe(false);
    expect(new TextDecoder().decode(lockFile.stdout)).toBe(
      `${path.join(runtimeRoot, '.deploy.lock')}\n`,
    );

    const resolvedRoot = await runProcessBytes(
      [process.execPath, runner, 'runtime-root'],
      root,
      { environmentWith: { FORCE_COLOR: '1' } },
    );
    expect(resolvedRoot.exitCode).toBe(0);
    expect(resolvedRoot.stdout.includes(0x1b)).toBe(false);
    expect(new TextDecoder().decode(resolvedRoot.stdout)).toBe(`${runtimeRoot}\n`);
  }, 30_000);
});
