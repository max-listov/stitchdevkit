import { afterAll, expect } from 'bun:test';
import { mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import {
  type PackageRegistry,
  startPackageRegistry,
} from '../../../../test/fixtures/package-registry.ts';
import {
  consumerBin,
  consumerEnvironment,
  installConsumer,
  packedDevkit,
  parseJsonOutput,
} from '../../../../test/fixtures/packed-consumer.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  INSTALL_FAILURE_CODE_LINE,
  installFailureCode,
} from '../src/node/update/install-terminal.ts';

/*
 * Native root acceptance proof for the packed `apps-install` entrypoint's authority boundary:
 * running the real packaged `entrypoints['apps-install']` and `node_modules/.bin/devkit apps-install`
 * as uid 0 against an isolated `--target-root` verifies:
 * 1. invalid authority JSON fails closed before writing anything;
 * 2. `--expected-authority` naming another version fails closed with `installer-version-mismatch`;
 * 3. `--expected-authority` matching the archive version against an unbound target root runs the
 *    real install transaction, fails closed at `proveNodeUpdateAuthority` with `authority-unbound`
 *    and `selfVerification: "failed"`, rolls back the isolated target root, and writes nothing to
 *    host `/etc/systemd/system` or `/usr/local/bin`.
 */

const roots = temporaryRoots();
const nativeTest = testRequiring(missingFrom(needs.linux(), needs.root()));
const COMMAND_TIMEOUT_MS = 240_000;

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

let registry: PackageRegistry | undefined;

afterAll(() => registry?.close());

nativeTest(
  'packed apps-install entrypoint enforces authority boundaries fail-closed and never writes to host roots',
  async () => {
    const workRoot = await realpath(await roots('devkit-apps-install-auth-'));
    const archive = await packedDevkit(path.join(workRoot, 'archives'));
    registry = await startPackageRegistry({ archives: [archive] });

    const consumer = await installConsumer({
      directory: path.join(workRoot, 'consumer'),
      registry,
      installRoots: ['.'],
      files: {
        'package.json': `${JSON.stringify(
          {
            name: 'shop-apps-install-auth',
            private: true,
            type: 'module',
            devDependencies: { stitchdevkit: archive.version },
          },
          null,
          2,
        )}\n`,
      },
    });

    const installedRoot = await realpath(
      path.join(consumer, 'node_modules/stitchdevkit'),
    );
    const manifest = PackageManifestSchema.parse(
      JSON.parse(await readFile(path.join(installedRoot, 'package.json'), 'utf8')),
    );
    const relativeEntrypoint = manifest.entrypoints['apps-install'];
    expect(relativeEntrypoint).toBeDefined();
    const entrypoint = path.resolve(installedRoot, relativeEntrypoint ?? '');
    const devkitBin = consumerBin(consumer, 'devkit');

    const isolatedTarget = path.join(workRoot, 'isolated-target');
    const homeDir = path.join(workRoot, 'home');
    await mkdir(isolatedTarget, { recursive: true });
    await mkdir(homeDir, { recursive: true });

    const environment = await consumerEnvironment({
      home: homeDir,
      nodeRoot: isolatedTarget,
    });

    const nonProbeSystemdUnits = async () =>
      (await readdir('/etc/systemd/system'))
        .filter((name) => !name.startsWith('devkit-probe-'))
        .sort();
    const hostSystemdBefore = await nonProbeSystemdUnits();
    const hostBinBefore = (await readdir('/usr/local/bin')).sort();

    /* 1. Malformed authority JSON fails closed before touching the target root. */
    const invalidAuth = path.join(workRoot, 'invalid-authority.json');
    await writeFile(invalidAuth, '{"version":"not-semver"}\n');
    const malformed = await runProcess(
      [
        devkitBin,
        'apps-install',
        '--target-root',
        isolatedTarget,
        '--expected-authority',
        invalidAuth,
        '--node-id',
        'probe-auth-node',
      ],
      consumer,
      { environment, timeoutMs: COMMAND_TIMEOUT_MS },
    );
    expect(malformed.exitCode).toBe(1);
    expect(
      TerminalFailedSchema.parse(
        parseJsonOutput(['devkit', 'apps-install'], malformed.stdout),
      ),
    ).toEqual({
      schema: 'node-surface-install-terminal/v1',
      status: 'failed',
      selfVerification: 'not-run',
    });
    expect(
      await Bun.file(path.join(isolatedTarget, 'usr/local/bin/devkit')).exists(),
    ).toBe(false);

    /* 2. Mismatched version in --expected-authority fails closed with installer-version-mismatch. */
    const [major, minor, patch] = archive.version.split('.').map(Number);
    const wrongVersion = `${major}.${minor}.${(patch ?? 0) + 99}`;
    const mismatchAuth = path.join(workRoot, 'mismatch-authority.json');
    await writeFile(
      mismatchAuth,
      `${JSON.stringify({
        version: wrongVersion,
        revision: 1,
        releaseDigest: 'b'.repeat(64),
      })}\n`,
    );
    const mismatched = await runProcess(
      [
        process.execPath,
        '--no-env-file',
        entrypoint,
        '--target-root',
        isolatedTarget,
        '--expected-authority',
        mismatchAuth,
        '--node-id',
        'probe-auth-node',
      ],
      consumer,
      { environment, timeoutMs: COMMAND_TIMEOUT_MS },
    );
    expect(mismatched.exitCode).toBe(1);
    expect(
      TerminalFailedSchema.parse(parseJsonOutput(['apps-install'], mismatched.stdout)),
    ).toEqual({
      schema: 'node-surface-install-terminal/v1',
      status: 'failed',
      selfVerification: 'not-run',
    });
    expect(mismatched.stderr).toContain(
      `${INSTALL_FAILURE_CODE_LINE}installer-version-mismatch`,
    );
    expect(installFailureCode(mismatched.stderr)).toBe('installer-version-mismatch');
    expect(
      await Bun.file(path.join(isolatedTarget, 'usr/local/bin/devkit')).exists(),
    ).toBe(false);

    /*
     * 3. Matching version in --expected-authority on an unbound isolated target root executes the
     *    real candidate proof, fails closed with authority-unbound + selfVerification: "failed",
     *    and rolls back the switched binaries inside isolatedTarget.
     */
    const unboundAuth = path.join(workRoot, 'unbound-authority.json');
    await writeFile(
      unboundAuth,
      `${JSON.stringify({
        version: archive.version,
        revision: 1,
        releaseDigest: 'c'.repeat(64),
      })}\n`,
    );
    const unbound = await runProcess(
      [
        process.execPath,
        '--no-env-file',
        entrypoint,
        '--target-root',
        isolatedTarget,
        '--expected-authority',
        unboundAuth,
        '--node-id',
        'probe-auth-node',
      ],
      consumer,
      { environment, timeoutMs: COMMAND_TIMEOUT_MS },
    );
    expect(unbound.exitCode).toBe(1);
    expect(
      TerminalFailedSchema.parse(parseJsonOutput(['apps-install'], unbound.stdout)),
    ).toEqual({
      schema: 'node-surface-install-terminal/v1',
      status: 'failed',
      selfVerification: 'failed',
    });
    expect(unbound.stderr).toContain(`${INSTALL_FAILURE_CODE_LINE}authority-unbound`);
    expect(installFailureCode(unbound.stderr)).toBe('authority-unbound');
    expect(
      await Bun.file(path.join(isolatedTarget, 'usr/local/bin/devkit')).exists(),
    ).toBe(false);
    expect(await Bun.file(path.join(isolatedTarget, 'usr/local/bin/apps')).exists()).toBe(
      false,
    );

    /* Host /etc/systemd/system (excluding concurrent devkit-probe-* native tests) and /usr/local/bin remain untouched. */
    expect(await nonProbeSystemdUnits()).toEqual(hostSystemdBefore);
    expect((await readdir('/usr/local/bin')).sort()).toEqual(hostBinBefore);
  },
  300_000,
);
