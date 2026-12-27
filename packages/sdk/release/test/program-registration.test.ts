import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { ProductBriefStatusSchema, ProgramRegistrationSchema } from 'stitchkit/products';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { shellQuote } from '../../src/shell-quote.ts';
import { DEVKIT_PROGRAM } from '../src/cli/program-identity.ts';
import { runDevkitCli } from '../src/devkit-cli.ts';
import { installHostApps } from '../src/host-apps/install.ts';
import {
  registerInstalledDevkit,
  stitchmuxProgramsDirectory,
} from '../src/node/update/program-registration.ts';

const roots = temporaryRoots();
const PACKAGE_ROOT = path.resolve(import.meta.dir, '../..');
const CLI_ENTRY = path.resolve(import.meta.dir, '../src/devkit-cli.ts');

/** Executable shim that runs the workspace CLI so tests verify the registered command actually starts. */
async function writeExecutableDevkitShim(_source: string, destination: string) {
  await mkdir(path.dirname(destination), { recursive: true });
  await writeFileAtomic(
    destination,
    `#!/bin/sh\nexec ${shellQuote(process.execPath)} --no-env-file ${shellQuote(CLI_ENTRY)} "$@"\n`,
    { mode: 0o755 },
  );
}

describe('StitchMux program registration for DevKit', () => {
  test('installHostApps registers one runnable file and repeats without creating a second one', async () => {
    const targetRoot = await roots('prog-reg-install-');
    const homeDirectory = '/fixture-home';
    const programsDir = stitchmuxProgramsDirectory({ targetRoot, homeDirectory });

    const first = await installHostApps({
      packageRoot: PACKAGE_ROOT,
      targetRoot,
      platform: 'linux',
      homeDirectory,
      nodeId: 'fixture-node',
      buildBinary: writeExecutableDevkitShim,
    });
    /* No StitchMux was here: its folder is made, and it finds the command when it comes. */
    expect(await readdir(programsDir)).toEqual([`${DEVKIT_PROGRAM.name}.json`]);

    const file = path.join(programsDir, `${DEVKIT_PROGRAM.name}.json`);
    const registration = ProgramRegistrationSchema.parse(
      JSON.parse(await readFile(file, 'utf8')),
    );
    const installedDevkit = first.commands.devkit;
    expect(installedDevkit).toBeDefined();
    expect(registration).toEqual({
      name: DEVKIT_PROGRAM.title,
      command: [installedDevkit ?? ''],
    });

    /* The command named in the registration file runs and answers status --brief --json. */
    const [registeredBinary] = registration.command;
    const run = await runProcess(
      [registeredBinary ?? '', 'status', '--brief', '--json'],
      targetRoot,
      {
        environment: {
          HOME: path.join(targetRoot, 'fixture-home'),
          PATH: '/usr/local/bin:/usr/bin:/bin',
          DEVKIT_NODE_ROOT: targetRoot,
        },
        exact: true,
      },
    );
    expect(run.exitCode).toBe(0);
    expect(ProductBriefStatusSchema.parse(JSON.parse(run.stdout)).tool).toBe(
      'stitchdevkit',
    );

    /* Repeat install (update) renews in place and never creates a second file. */
    await installHostApps({
      packageRoot: PACKAGE_ROOT,
      targetRoot,
      platform: 'linux',
      homeDirectory,
      nodeId: 'fixture-node',
      buildBinary: writeExecutableDevkitShim,
    });
    expect(await readdir(programsDir)).toEqual([`${DEVKIT_PROGRAM.name}.json`]);
  });

  test('node installation takes precedence over standalone until the node command is removed', async () => {
    const targetRoot = await roots('prog-reg-precedence-');
    const homeDirectory = '/fixture-home';
    const programsDir = stitchmuxProgramsDirectory({ targetRoot, homeDirectory });
    const standaloneHome = path.join(targetRoot, 'fixture-home');
    const standaloneCommand = path.join(standaloneHome, '.local', 'bin', 'devkit');
    await writeExecutableDevkitShim('', standaloneCommand);

    /* Standalone installs first and registers its own command. */
    expect(
      registerInstalledDevkit({
        commandPath: standaloneCommand,
        targetRoot,
        homeDirectory,
        scope: 'standalone',
      }),
    ).toBe('registered');
    const file = path.join(programsDir, `${DEVKIT_PROGRAM.name}.json`);
    expect(
      ProgramRegistrationSchema.parse(JSON.parse(await readFile(file, 'utf8'))).command,
    ).toEqual([standaloneCommand]);

    /* Node installation replaces the standalone entry with the node command. */
    const nodeReceipt = await installHostApps({
      packageRoot: PACKAGE_ROOT,
      targetRoot,
      platform: 'linux',
      homeDirectory,
      nodeId: 'fixture-node',
      buildBinary: writeExecutableDevkitShim,
    });
    const nodeCommand = nodeReceipt.commands.devkit ?? '';
    expect(
      ProgramRegistrationSchema.parse(JSON.parse(await readFile(file, 'utf8'))).command,
    ).toEqual([nodeCommand]);

    /* Subsequent standalone settle keeps the node entry while the node command still exists. */
    let out = '';
    const keptCode = await runDevkitCli({
      args: [
        'apps-install',
        '--register-program',
        '--target-root',
        targetRoot,
        '--home-directory',
        homeDirectory,
      ],
      stdout: (text) => {
        out += text;
      },
      stderr: () => undefined,
    });
    expect(keptCode).toBe(0);
    expect(JSON.parse(out)).toEqual({
      status: 'kept-node',
      command: standaloneCommand,
    });
    expect(
      ProgramRegistrationSchema.parse(JSON.parse(await readFile(file, 'utf8'))).command,
    ).toEqual([nodeCommand]);

    /* Once the node command is gone, standalone registration takes over. */
    await rm(nodeCommand);
    out = '';
    const takeoverCode = await runDevkitCli({
      args: [
        'apps-install',
        '--register-program',
        '--target-root',
        targetRoot,
        '--home-directory',
        homeDirectory,
      ],
      stdout: (text) => {
        out += text;
      },
      stderr: () => undefined,
    });
    expect(takeoverCode).toBe(0);
    expect(JSON.parse(out)).toEqual({
      status: 'registered',
      command: standaloneCommand,
    });
    expect(
      ProgramRegistrationSchema.parse(JSON.parse(await readFile(file, 'utf8'))).command,
    ).toEqual([standaloneCommand]);
  });

  test('write failures warn on stderr and never fail installHostApps or standalone settle', async () => {
    const targetRoot = await roots('prog-reg-fail-');
    const homeDirectory = '/fixture-home';
    const programsPath = stitchmuxProgramsDirectory({ targetRoot, homeDirectory });
    /* Make `programs` a regular file so registration fails when opening/writing inside it. */
    await mkdir(path.dirname(programsPath), { recursive: true });
    await writeFileAtomic(programsPath, 'not a directory\n', { mode: 0o600 });

    /* 1. installHostApps completes cleanly and does not throw when registration fails. */
    const warnings: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    };
    let receipt: Awaited<ReturnType<typeof installHostApps>> | null = null;
    try {
      receipt = await installHostApps({
        packageRoot: PACKAGE_ROOT,
        targetRoot,
        platform: 'linux',
        homeDirectory,
        nodeId: 'fixture-node',
        buildBinary: writeExecutableDevkitShim,
      });
    } finally {
      console.error = originalError;
    }
    expect(receipt?.commands.devkit).toBeDefined();
    expect(
      warnings.some((line) => line.includes('devkit program registration skipped')),
    ).toBe(true);
    /* The installed node command still runs after a failed registration. */
    const nodeCheck = await runProcess(
      [receipt?.commands.devkit ?? '', 'status', '--brief', '--json'],
      targetRoot,
      {
        environment: {
          HOME: path.join(targetRoot, 'fixture-home'),
          PATH: '/usr/local/bin:/usr/bin:/bin',
          DEVKIT_NODE_ROOT: targetRoot,
        },
        exact: true,
      },
    );
    expect(nodeCheck.exitCode).toBe(0);
    expect(ProductBriefStatusSchema.parse(JSON.parse(nodeCheck.stdout)).tool).toBe(
      'stitchdevkit',
    );

    /* 2. Standalone `devkit apps-install --register-program` warns on stderr and exits 0. */
    const standaloneHome = await roots('prog-reg-cli-fail-');
    const standaloneProgramsPath = stitchmuxProgramsDirectory({
      homeDirectory: standaloneHome,
    });
    const standaloneCommand = path.join(standaloneHome, '.local', 'bin', 'devkit');
    await mkdir(path.dirname(standaloneProgramsPath), { recursive: true });
    await writeFileAtomic(standaloneProgramsPath, 'not a directory\n', { mode: 0o600 });
    await writeExecutableDevkitShim('', standaloneCommand);

    const cliRun = await runProcess(
      [
        process.execPath,
        '--no-env-file',
        CLI_ENTRY,
        'apps-install',
        '--register-program',
        '--home-directory',
        standaloneHome,
      ],
      standaloneHome,
      {
        environment: {
          HOME: standaloneHome,
          PATH: '/usr/local/bin:/usr/bin:/bin',
        },
        exact: true,
      },
    );
    expect(cliRun.exitCode).toBe(0);
    expect(JSON.parse(cliRun.stdout)).toEqual({
      status: 'failed',
      command: standaloneCommand,
    });
    expect(cliRun.stderr).toContain('devkit program registration skipped');
    /* The installed standalone command still runs after a failed registration. */
    const standaloneCheck = await runProcess(
      [standaloneCommand, 'status', '--brief', '--json'],
      standaloneHome,
      {
        environment: {
          HOME: standaloneHome,
          PATH: '/usr/local/bin:/usr/bin:/bin',
          DEVKIT_NODE_ROOT: standaloneHome,
        },
        exact: true,
      },
    );
    expect(standaloneCheck.exitCode).toBe(0);
    expect(ProductBriefStatusSchema.parse(JSON.parse(standaloneCheck.stdout)).tool).toBe(
      'stitchdevkit',
    );
  });

  test('standalone --register-program repeats idempotently and source runs never write', async () => {
    const home = await roots('prog-reg-cli-');
    const commandPath = path.join(home, '.local', 'bin', 'devkit');
    const programsDir = stitchmuxProgramsDirectory({ homeDirectory: home });

    /* Source runs without an installed command refuse --register-program and write nothing. */
    let out = '';
    const missingCode = await runDevkitCli({
      args: ['apps-install', '--register-program', '--home-directory', home],
      stdout: (text) => {
        out += text;
      },
      stderr: () => undefined,
    });
    expect(missingCode).toBe(1);
    await expect(readdir(programsDir)).rejects.toThrow();

    /* Normal source commands (status --brief --json) never write a registration file. */
    out = '';
    const statusCode = await runDevkitCli({
      args: ['status', '--brief', '--json'],
      location: { platform: 'linux', targetRoot: home, homeDirectory: home },
      stdout: (text) => {
        out += text;
      },
      stderr: () => undefined,
    });
    expect(statusCode).toBe(0);
    await expect(readdir(programsDir)).rejects.toThrow();

    /* Once installed, --register-program registers it and repeats idempotently. */
    await writeExecutableDevkitShim('', commandPath);
    out = '';
    const firstCode = await runDevkitCli({
      args: ['apps-install', '--register-program', '--home-directory', home],
      stdout: (text) => {
        out += text;
      },
      stderr: () => undefined,
    });
    expect(firstCode).toBe(0);
    expect(JSON.parse(out)).toEqual({ status: 'registered', command: commandPath });
    expect(await readdir(programsDir)).toEqual(['devkit.json']);

    out = '';
    const repeatCode = await runDevkitCli({
      args: ['apps-install', '--register-program', '--home-directory', home],
      stdout: (text) => {
        out += text;
      },
      stderr: () => undefined,
    });
    expect(repeatCode).toBe(0);
    expect(JSON.parse(out)).toEqual({ status: 'unchanged', command: commandPath });
    expect(await readdir(programsDir)).toEqual(['devkit.json']);
  });
});
