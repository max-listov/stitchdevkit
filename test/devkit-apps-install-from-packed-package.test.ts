import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmod, mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isMissing } from 'stitchdevkit/fs';
import { z } from 'zod';
import { appIconDigest } from '../packages/sdk/release/src/host-apps/macos-bundle/icon.ts';
import { runUnprivileged } from './fixtures/as-unprivileged.ts';
import {
  type PackageRegistry,
  type PackedArchive,
  startPackageRegistry,
} from './fixtures/package-registry.ts';
import {
  consumerBin,
  consumerEnvironment,
  installConsumer,
  packedDevkit,
  parseJsonOutput,
} from './fixtures/packed-consumer.ts';
import { hostUnitsOutsideProbes } from './fixtures/probe-units.ts';
import { runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

/*
 * Acceptance proof for the real `apps-install` CLI entrypoints shipped inside the packed
 * `stitchdevkit` archive (`node_modules/.bin/devkit apps-install` and the package's
 * `entrypoints['apps-install']`), executed strictly as child processes without importing
 * `installHostApps` in-process:
 * - argv parsing (`--help`, unknown flags, invalid flag schemas/combinations);
 * - platform privilege and update authority checks under an unprivileged account;
 * - fail-closed authority & isolated `--target-root` boundary with zero host writes.
 */

const temp = temporaryRoots({ lifetime: 'file' });
const COMMAND_TIMEOUT_MS = 60_000;

async function hostEntries(directory: string) {
  try {
    const entries = await readdir(directory);
    return directory === '/etc/systemd/system'
      ? hostUnitsOutsideProbes(entries)
      : entries.sort();
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

const PackageManifestSchema = z
  .object({
    name: z.string(),
    version: z.string(),
    entrypoints: z.record(z.string(), z.string()),
  })
  .loose();

const TerminalFailedSchema = z.strictObject({
  schema: z.literal('node-surface-install-terminal/v1'),
  status: z.literal('failed'),
  selfVerification: z.enum(['failed', 'not-run']),
});

const UnprivilegedResultSchema = z.strictObject({
  uid: z.number().int().positive(),
  devkitCli: z.strictObject({
    exitCode: z.number().int(),
    stdout: z.string(),
    stderr: z.string(),
  }),
  directEntrypoint: z.strictObject({
    exitCode: z.number().int(),
    stdout: z.string(),
    stderr: z.string(),
  }),
  targetEntries: z.array(z.string()),
});

let root = '';
let archive: PackedArchive;
let registry: PackageRegistry;
let consumer = '';
let devkitBin = '';
let appsInstallEntrypoint = '';
let realBun = '';
let environment: Record<string, string> = {};

function entrypointsUnderTest(): ReadonlyArray<
  readonly [string, readonly [string, ...string[]]]
> {
  return [
    ['devkit apps-install', [devkitBin, 'apps-install']],
    ['entrypoints.apps-install', [realBun, '--no-env-file', appsInstallEntrypoint]],
  ];
}

beforeAll(async () => {
  root = await realpath(await temp.shortRoot('devkit-apps-install-'));
  await chmod(root, 0o755);
  realBun = await realpath(process.execPath);
  archive = await packedDevkit(path.join(root, 'archives'));
  registry = await startPackageRegistry({ archives: [archive] });

  consumer = await installConsumer({
    directory: path.join(root, 'consumer'),
    registry,
    installRoots: ['.'],
    files: {
      'package.json': `${JSON.stringify(
        {
          name: 'shop-apps-install',
          private: true,
          type: 'module',
          devDependencies: { stitchdevkit: archive.version },
        },
        null,
        2,
      )}\n`,
    },
  });
  await chmod(consumer, 0o755);

  devkitBin = consumerBin(consumer, 'devkit');
  const installedRoot = await realpath(path.join(consumer, 'node_modules/stitchdevkit'));
  const manifest = PackageManifestSchema.parse(
    JSON.parse(await readFile(path.join(installedRoot, 'package.json'), 'utf8')),
  );
  const relativeEntrypoint = manifest.entrypoints['apps-install'];
  expect(relativeEntrypoint).toBeDefined();
  appsInstallEntrypoint = path.resolve(installedRoot, relativeEntrypoint ?? '');

  environment = await consumerEnvironment({
    home: await temp('devkit-apps-install-home-'),
    nodeRoot: await temp('devkit-apps-install-node-'),
  });
}, 300_000);

afterAll(() => registry?.close());

describe('packed apps-install entrypoint: argv, uid boundary and fail-closed authority', () => {
  test('the packed installer carries the application icon where no file of the package exists', async () => {
    const installed = path.join(consumer, 'node_modules/stitchdevkit');
    const bundleSource = path.join(installed, 'release/src/host-apps/macos-bundle');
    expect(await readdir(bundleSource)).not.toContain('app-icon');
    const alone = await temp('devkit-app-icon-');
    const entry = path.join(alone, 'entry.js');
    const program = path.join(alone, 'program.js');
    await writeFile(
      entry,
      `import { appIconDigest } from ${JSON.stringify(path.join(bundleSource, 'icon.js'))};\nconsole.log(appIconDigest());\n`,
    );
    const built = await runProcess(
      [realBun, 'build', entry, '--target=bun', '--outfile', program],
      consumer,
      { environment, timeoutMs: COMMAND_TIMEOUT_MS },
    );
    expect(built.exitCode, built.stderr).toBe(0);
    const ran = await runProcess([realBun, program], alone, {
      environment,
      timeoutMs: COMMAND_TIMEOUT_MS,
    });
    expect(ran.stdout.trim(), ran.stderr).toBe(appIconDigest());
  });

  test('both packed entrypoints parse --help and reject unknown or malformed flags without touching disk', async () => {
    const isolatedTarget = path.join(root, 'argv-target');
    await mkdir(isolatedTarget, { recursive: true });

    for (const [label, baseArgv] of entrypointsUnderTest()) {
      const help = await runProcess([...baseArgv, '--help'], consumer, {
        environment,
        timeoutMs: COMMAND_TIMEOUT_MS,
      });
      expect(help.exitCode, `${label} --help failed:\n${help.stderr}`).toBe(0);
      expect(help.stdout, label).toContain('Usage: devkit-apps-install');
      expect(help.stdout, label).toContain('--target-root');
      expect(help.stdout, label).toContain('--expected-authority');
      expect(help.stdout, label).toContain('--node-id');

      const bogusWithValue = await runProcess(
        [...baseArgv, '--target-root', isolatedTarget, '--bogus-flag', 'value'],
        consumer,
        { environment, timeoutMs: COMMAND_TIMEOUT_MS },
      );
      expect(bogusWithValue.exitCode, label).toBe(1);
      expect(
        TerminalFailedSchema.parse(
          parseJsonOutput(baseArgv, bogusWithValue.stdout.trim()),
        ),
        label,
      ).toEqual({
        schema: 'node-surface-install-terminal/v1',
        status: 'failed',
        selfVerification: 'not-run',
      });
      expect(bogusWithValue.stderr, label).toContain('unknown option: --bogus-flag');

      const bareBogus = await runProcess([...baseArgv, '--bogus-flag'], consumer, {
        environment,
        timeoutMs: COMMAND_TIMEOUT_MS,
      });
      expect(bareBogus.exitCode, label).toBe(1);
      expect(bareBogus.stderr, label).toContain('Usage: devkit-apps-install');

      const badAuthorityPath = await runProcess(
        [
          ...baseArgv,
          '--target-root',
          isolatedTarget,
          '--expected-authority',
          'relative/auth.json',
        ],
        consumer,
        { environment, timeoutMs: COMMAND_TIMEOUT_MS },
      );
      expect(badAuthorityPath.exitCode, label).toBe(1);
      expect(
        TerminalFailedSchema.parse(
          parseJsonOutput(baseArgv, badAuthorityPath.stdout.trim()),
        ),
        label,
      ).toEqual({
        schema: 'node-surface-install-terminal/v1',
        status: 'failed',
        selfVerification: 'not-run',
      });

      const unmatchedOrigin = await runProcess(
        [
          ...baseArgv,
          '--target-root',
          isolatedTarget,
          '--origin-root',
          path.join(root, 'origin'),
        ],
        consumer,
        { environment, timeoutMs: COMMAND_TIMEOUT_MS },
      );
      expect(unmatchedOrigin.exitCode, label).toBe(1);
      expect(unmatchedOrigin.stderr, label).toContain('--origin-root and --trust-key');
    }

    expect(await readdir(isolatedTarget)).toEqual([]);
  }, 120_000);

  test('both packed entrypoints enforce the platform boundary before writing to the target root or host', async () => {
    /* A user can install on macOS, where an invalid revision must stop both commands. */
    const userInstall = process.platform === 'darwin';
    const authorityFile = path.join(root, 'expected-authority.json');
    await writeFile(
      authorityFile,
      `${JSON.stringify({
        version: archive.version,
        revision: userInstall ? 0 : 1,
        releaseDigest: 'a'.repeat(64),
      })}\n`,
    );
    await chmod(authorityFile, 0o644);

    const hostSystemdBefore = await hostEntries('/etc/systemd/system');
    const hostBinBefore = await hostEntries('/usr/local/bin');

    const probeSource = [
      "import { mkdirSync, readdirSync } from 'node:fs';",
      "import os from 'node:os';",
      "import path from 'node:path';",
      `const bunExec = ${JSON.stringify(realBun)};`,
      `const devkit = ${JSON.stringify(devkitBin)};`,
      `const entry = ${JSON.stringify(appsInstallEntrypoint)};`,
      `const authority = ${JSON.stringify(authorityFile)};`,
      "const target = path.join(os.tmpdir(), 'isolated-target');",
      'mkdirSync(target, { recursive: true });',
      'const decoder = new TextDecoder();',
      'const childEnv = {',
      '  ...process.env,',
      "  PATH: path.dirname(bunExec) + ':/usr/local/bin:/usr/bin:/bin',",
      '};',
      'function invoke(argv) {',
      '  const res = Bun.spawnSync(argv, { cwd: os.tmpdir(), env: childEnv, stdout: "pipe", stderr: "pipe" });',
      '  return {',
      '    exitCode: res.exitCode,',
      '    stdout: decoder.decode(res.stdout).trim(),',
      '    stderr: decoder.decode(res.stderr).trim(),',
      '  };',
      '}',
      'const devkitCli = invoke([devkit, "apps-install", "--target-root", target, "--expected-authority", authority]);',
      'const directEntrypoint = invoke([bunExec, "--no-env-file", entry, "--target-root", target, "--expected-authority", authority]);',
      'console.log(JSON.stringify({',
      '  uid: process.getuid(),',
      '  devkitCli,',
      '  directEntrypoint,',
      '  targetEntries: readdirSync(target),',
      '}));',
      '',
    ].join('\n');

    const observed = UnprivilegedResultSchema.parse(await runUnprivileged(probeSource));
    expect(observed.uid).not.toBe(0);
    for (const run of [observed.devkitCli, observed.directEntrypoint]) {
      expect(run.exitCode).toBe(1);
      expect(TerminalFailedSchema.parse(JSON.parse(run.stdout))).toEqual({
        schema: 'node-surface-install-terminal/v1',
        status: 'failed',
        selfVerification: 'not-run',
      });
      if (userInstall) {
        expect(run.stderr).toContain('"too_small"');
        expect(run.stderr).toContain('"revision"');
      } else {
        expect(run.stderr).toContain(
          'devkit-apps-install requires the host root privilege boundary',
        );
      }
    }
    expect(observed.targetEntries).toEqual([]);

    expect(await hostEntries('/etc/systemd/system')).toEqual(hostSystemdBefore);
    expect(await hostEntries('/usr/local/bin')).toEqual(hostBinBefore);
  }, 120_000);
});
