import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { runProcess, spawnUnderTest } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { sha256Hex } from '../../src/canonical-json.ts';
import type { runFiniteCommand } from '../../src/command.ts';
import { appIconIcns } from '../../src/package-app-icon.ts';
import { waitForResidentReader } from '../src/host-apps/install/resident-reader.ts';
import { parseHostAppsInstallOptions } from '../src/host-apps/install-cli-options.ts';
import { ensureSignedBundle } from '../src/host-apps/macos-bundle/bundle.ts';
import {
  assertValidSigningIdentity,
  discoverSigningIdentity,
  MacosBundleError,
  signBundle,
  verifySignedBundle,
} from '../src/host-apps/macos-bundle/codesign.ts';
import { appIconDigest, writeAppIconIcns } from '../src/host-apps/macos-bundle/icon.ts';
import { compileLauncherBinary } from '../src/host-apps/macos-bundle/launcher.ts';
import {
  DEVKIT_BUNDLE_EXECUTABLE,
  DEVKIT_BUNDLE_IDENTIFIER,
  devkitBundlePaths,
} from '../src/host-apps/macos-bundle/paths.ts';
import { readPreviousGenerationWriters } from '../src/node/update/previous-writers.ts';
import { darwinProcessTable } from '../src/node/update/process-table.ts';
import { nodeUpdateChildEnvironment } from '../src/node/update/verification.ts';

const tempRoot = temporaryRoots();
const SAMPLE_IDENTITY = 'Developer ID Application: Example Corp (TEAM123456)';

function fakeCommandOutcome(input: {
  exitCode: number;
  stdout?: string;
  stderr?: string;
}): Awaited<ReturnType<typeof runFiniteCommand>> {
  return {
    exitCode: input.exitCode,
    signal: null,
    descendantsStopped: false,
    stdout: new TextEncoder().encode(input.stdout ?? ''),
    stderr: new TextEncoder().encode(input.stderr ?? ''),
  };
}

function codesignDisplay(
  overrides: {
    identifier?: string;
    authority?: string;
    teamIdentifier?: string;
    cdHash?: string;
    signature?: string;
  } = {},
): string {
  return [
    'Executable=/Users/example-user/.local/libexec/StitchDevKit Service.app/Contents/MacOS/stitchdevkit-launcher',
    `Identifier=${overrides.identifier ?? DEVKIT_BUNDLE_IDENTIFIER}`,
    'Format=app bundle with Mach-O thin (arm64)',
    `CDHash=${overrides.cdHash ?? '1234567890abcdef1234567890abcdef12345678'}`,
    ...(overrides.signature !== undefined ? [`Signature=${overrides.signature}`] : []),
    ...(overrides.authority !== ''
      ? [
          `Authority=${overrides.authority ?? SAMPLE_IDENTITY}`,
          'Authority=Developer ID Certification Authority',
          'Authority=Apple Root CA',
        ]
      : []),
    `TeamIdentifier=${overrides.teamIdentifier ?? 'TEAM123456'}`,
  ].join('\n');
}

/** Converts Info.json to real Apple XML plist via python3 plistlib for Linux tests. */
async function convertJsonToXmlPlist(jsonPath: string, plistPath: string): Promise<void> {
  const result = await runProcess(
    [
      'python3',
      '-c',
      [
        'import json, plistlib, sys',
        'with open(sys.argv[1], "r", encoding="utf-8") as fh:',
        '    data = json.load(fh)',
        'with open(sys.argv[2], "wb") as out:',
        '    plistlib.dump(data, out, fmt=plistlib.FMT_XML)',
      ].join('\n'),
      jsonPath,
      plistPath,
    ],
    process.cwd(),
  );
  if (result.exitCode !== 0) {
    throw new Error(`python3 plist conversion failed: ${result.stderr}`);
  }
}

async function swapViaTemp(stagingPath: string, targetPath: string): Promise<void> {
  const pivot = `${targetPath}.swap-pivot`;
  await rename(targetPath, pivot);
  await rename(stagingPath, targetPath);
  await rename(pivot, stagingPath);
}

describe('thin C launcher for StitchDevKit.app', () => {
  test('enforces fail-closed getppid() != 1 guard with exit 125 unless test macro is enabled', async () => {
    const dir = await tempRoot('devkit-launcher-guard-');
    const launcher = path.join(dir, DEVKIT_BUNDLE_EXECUTABLE);
    await compileLauncherBinary({ outputPath: launcher, compiler: 'cc' });
    const run = await runProcess([launcher, '/bin/true'], dir);
    expect(run.exitCode).toBe(125);
    expect(run.stderr).toContain('refusing non-launchd launch');
  });

  test('preserves multi-call argv[0] symlink dispatch, forwards arguments and exit status', async () => {
    const dir = await tempRoot('devkit-launcher-dispatch-');
    const launcher = path.join(dir, DEVKIT_BUNDLE_EXECUTABLE);
    await compileLauncherBinary({
      outputPath: launcher,
      compiler: 'cc',
      allowNonLaunchd: true,
    });

    const multicallTarget = path.join(dir, 'stitchdevkit-node');
    await writeFile(
      multicallTarget,
      '#!/bin/sh\nprintf "argv0=%s args=%s\\n" "$0" "$*"\nexit "$TEST_EXIT_CODE"\n',
    );
    await chmod(multicallTarget, 0o755);
    const symlinkEntry = path.join(dir, 'node-read-service');
    await symlink('stitchdevkit-node', symlinkEntry);

    const ok = await runProcess([launcher, symlinkEntry, '--mode', 'resident'], dir, {
      environmentWith: { TEST_EXIT_CODE: '0' },
    });
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout.trim()).toBe(`argv0=${symlinkEntry} args=--mode resident`);

    const customExit = await runProcess([launcher, symlinkEntry], dir, {
      environmentWith: { TEST_EXIT_CODE: '42' },
    });
    expect(customExit.exitCode).toBe(42);

    const missingArgs = await runProcess([launcher], dir);
    expect(missingArgs.exitCode).toBe(64);

    const missingTarget = await runProcess([launcher, path.join(dir, 'absent-bin')], dir);
    expect(missingTarget.exitCode).toBe(127);
  });

  test('forwards SIGTERM, SIGINT, SIGHUP and SIGQUIT to the spawned child and reaps via waitpid', async () => {
    const dir = await tempRoot('devkit-launcher-signals-');
    const launcher = path.join(dir, DEVKIT_BUNDLE_EXECUTABLE);
    await compileLauncherBinary({
      outputPath: launcher,
      compiler: 'cc',
      allowNonLaunchd: true,
    });

    const signals: ReadonlyArray<'SIGTERM' | 'SIGINT' | 'SIGHUP' | 'SIGQUIT'> = [
      'SIGTERM',
      'SIGINT',
      'SIGHUP',
      'SIGQUIT',
    ];
    for (const signalName of signals) {
      const readyFile = path.join(dir, `ready-${signalName}`);
      const caughtFile = path.join(dir, `caught-${signalName}`);
      const target = path.join(dir, `trap-${signalName}.sh`);
      await writeFile(
        target,
        [
          '#!/bin/sh',
          'spid=""',
          `trap 'printf "${signalName}" > "${caughtFile}"; [ -n "$spid" ] && kill "$spid" 2>/dev/null && wait "$spid" 2>/dev/null; exit 0' ${signalName.slice(3)}`,
          'sleep 60 & spid=$!',
          `printf ready > "${readyFile}"`,
          'wait',
        ].join('\n'),
      );
      await chmod(target, 0o755);

      const proc = spawnUnderTest([launcher, target], {
        cwd: dir,
        stdout: 'pipe',
        stderr: 'pipe',
      });

      await until(
        () => Bun.file(readyFile).exists(),
        5_000,
        `launcher child ready for ${signalName}`,
      );

      process.kill(proc.pid, signalName);
      const exitCode = await proc.exited;
      expect(exitCode).toBe(0);
      expect(await readFile(caughtFile, 'utf8')).toBe(signalName);
    }
  });

  test('preserves errno inside forward_signal when kill returns ESRCH after child exits', async () => {
    const dir = await tempRoot('devkit-launcher-errno-');
    const launcher = path.join(dir, DEVKIT_BUNDLE_EXECUTABLE);
    await compileLauncherBinary({
      outputPath: launcher,
      compiler: 'cc',
      allowNonLaunchd: true,
    });

    const readyFile = path.join(dir, 'ready');
    const target = path.join(dir, 'short-child.sh');
    await writeFile(
      target,
      [
        '#!/bin/sh',
        'spid=""',
        'trap \'[ -n "$spid" ] && kill "$spid" 2>/dev/null && wait "$spid" 2>/dev/null; exit 0\' TERM',
        'sleep 60 & spid=$!',
        `printf ready > "${readyFile}"`,
        'wait',
      ].join('\n'),
    );
    await chmod(target, 0o755);

    const proc = spawnUnderTest([launcher, target], {
      cwd: dir,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    await until(() => Bun.file(readyFile).exists(), 5_000, 'launcher child ready');

    // Burst signals so the handler can fire even as the child exits (where kill() fails with ESRCH).
    for (let burst = 0; burst < 3; burst += 1) {
      try {
        process.kill(proc.pid, 'SIGTERM');
      } catch {
        break;
      }
    }
    const exitCode = await proc.exited;
    expect(exitCode).not.toBe(126);
  });
});

describe('macOS AppIcon.icns generator', () => {
  test('ships the project artwork as an Apple ICNS container with valid PNG entries', async () => {
    const dir = await tempRoot('devkit-icon-');
    const iconPath = path.join(dir, 'AppIcon.icns');
    const digest = await writeAppIconIcns(iconPath);
    const bytes = await readFile(iconPath);

    expect(digest).toBe(appIconDigest());
    expect(digest).toBe(sha256Hex(bytes));
    expect(bytes.subarray(0, 4).toString('ascii')).toBe('icns');
    expect(bytes.readUInt32BE(4)).toBe(bytes.length);

    const parsedChunks: Array<{ type: string; width: number; height: number }> = [];
    let offset = 8;
    while (offset < bytes.length) {
      const type = bytes.subarray(offset, offset + 4).toString('ascii');
      const length = bytes.readUInt32BE(offset + 4);
      const payload = bytes.subarray(offset + 8, offset + length);
      expect(
        payload
          .subarray(0, 8)
          .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
      ).toBe(true);
      const width = payload.readUInt32BE(16);
      const height = payload.readUInt32BE(20);
      parsedChunks.push({ type, width, height });
      offset += length;
    }
    expect(parsedChunks).toEqual([
      { type: 'ic11', width: 32, height: 32 },
      { type: 'ic12', width: 64, height: 64 },
      { type: 'ic07', width: 128, height: 128 },
      { type: 'ic08', width: 256, height: 256 },
      { type: 'ic09', width: 512, height: 512 },
    ]);
    /* The approved pictures. A new icon changes its digest and raises DEVKIT_BUNDLE_VERSION. */
    const pictures = path.join(import.meta.dir, '../src/host-apps/macos-bundle/app-icon');
    const digestOf = (build: string) =>
      sha256Hex(appIconIcns(path.join(pictures, build)));
    expect(digest).toBe(digestOf('tree'));
    expect([digestOf('release'), digestOf('tree')]).toEqual([
      '7654e429f814192c57dff3f66a24f8f60e63d124c1975496a845822ac7b20b40',
      'f6dc49555ed1f4917efd19d86876775d50e32eda08db24ccb9d432d7965b822b',
    ]);
  });
});

describe('codesign fail-closed identity and verification', () => {
  test('refuses ad-hoc "-", empty strings and non-Developer-ID identities fail-closed', async () => {
    for (const bad of ['', '   ', '-']) {
      expect(() => assertValidSigningIdentity(bad)).toThrow(MacosBundleError);
      try {
        assertValidSigningIdentity(bad);
      } catch (error) {
        expect(error).toBeInstanceOf(MacosBundleError);
        if (error instanceof MacosBundleError) {
          expect(error.code).toBe('adhoc-signing-forbidden');
        }
      }
    }
    expect(() =>
      assertValidSigningIdentity('Apple Development: Example (TEAM123456)'),
    ).toThrow(MacosBundleError);
    expect(assertValidSigningIdentity(SAMPLE_IDENTITY)).toBe(SAMPLE_IDENTITY);
    expect(assertValidSigningIdentity('A'.repeat(40))).toBe('A'.repeat(40));

    let calls = 0;
    await expect(
      signBundle({
        bundlePath: '/Users/example-user/.local/libexec/StitchDevKit Service.app',
        identity: '-',
        identifier: DEVKIT_BUNDLE_IDENTIFIER,
        run: async () => {
          calls += 1;
          return fakeCommandOutcome({ exitCode: 0 });
        },
      }),
    ).rejects.toThrow('adhoc-signing-forbidden');
    expect(calls).toBe(0);

    const signArgv: string[][] = [];
    await signBundle({
      bundlePath: '/Users/example-user/.local/libexec/StitchDevKit Service.app',
      identity: SAMPLE_IDENTITY,
      identifier: DEVKIT_BUNDLE_IDENTIFIER,
      run: async (command) => {
        signArgv.push([...command.argv]);
        return fakeCommandOutcome({ exitCode: 0 });
      },
    });
    expect(signArgv).toEqual([
      [
        '/usr/bin/codesign',
        '--force',
        '--options',
        'runtime',
        '--timestamp=none',
        '--identifier',
        DEVKIT_BUNDLE_IDENTIFIER,
        '--sign',
        SAMPLE_IDENTITY,
        '/Users/example-user/.local/libexec/StitchDevKit Service.app',
      ],
    ]);
  });

  test('discovers a single Developer ID identity and refuses missing, ambiguous or ad-hoc env', async () => {
    const single = await discoverSigningIdentity({
      env: {},
      run: async () =>
        fakeCommandOutcome({
          exitCode: 0,
          stdout: `  1) AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA "${SAMPLE_IDENTITY}"\n     1 valid identities found\n`,
        }),
    });
    expect(single).toBe(SAMPLE_IDENTITY);

    await expect(
      discoverSigningIdentity({
        env: {},
        run: async () =>
          fakeCommandOutcome({ exitCode: 0, stdout: '     0 valid identities found\n' }),
      }),
    ).rejects.toThrow('signing-identity-not-found');

    await expect(
      discoverSigningIdentity({
        env: {},
        run: async () =>
          fakeCommandOutcome({
            exitCode: 0,
            stdout: [
              `  1) AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA "${SAMPLE_IDENTITY}"`,
              '  2) BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB "Developer ID Application: Other Corp (TEAM999999)"',
            ].join('\n'),
          }),
      }),
    ).rejects.toThrow('signing-identity-ambiguous');

    await expect(
      discoverSigningIdentity({
        env: { DEVKIT_SIGNING_IDENTITY: '-' },
      }),
    ).rejects.toThrow('adhoc-signing-forbidden');
  });

  test('verifySignedBundle requires strict verify plus Developer ID, TeamIdentifier and exact Identifier', async () => {
    const verifyWith = (
      verifyExit: number,
      describeStderr: string,
      expectedIdentity?: string,
    ) =>
      verifySignedBundle({
        bundlePath: '/Users/example-user/.local/libexec/StitchDevKit Service.app',
        expectedIdentifier: DEVKIT_BUNDLE_IDENTIFIER,
        ...(expectedIdentity ? { expectedIdentity } : {}),
        run: async (command) =>
          command.argv.includes('--verify')
            ? fakeCommandOutcome({
                exitCode: verifyExit,
                stderr: verifyExit === 0 ? '' : 'invalid signature',
              })
            : fakeCommandOutcome({ exitCode: 0, stderr: describeStderr }),
      });

    expect(await verifyWith(0, codesignDisplay(), SAMPLE_IDENTITY)).toEqual({
      ok: true,
      identifier: DEVKIT_BUNDLE_IDENTIFIER,
      authority: SAMPLE_IDENTITY,
      teamIdentifier: 'TEAM123456',
      cdHash: '1234567890abcdef1234567890abcdef12345678',
    });

    expect((await verifyWith(1, codesignDisplay())).ok).toBe(false);
    expect(await verifyWith(0, codesignDisplay({ signature: 'adhoc' }))).toMatchObject({
      ok: false,
      reason: 'adhoc-signature-forbidden',
    });
    expect(await verifyWith(0, codesignDisplay({ identifier: 'a.out' }))).toMatchObject({
      ok: false,
      reason: 'identifier-mismatch',
    });
    expect(
      await verifyWith(
        0,
        codesignDisplay({ authority: 'Apple Development: Dev (TEAM123456)' }),
      ),
    ).toMatchObject({
      ok: false,
      reason: 'authority-not-developer-id',
    });
    expect(
      await verifyWith(0, codesignDisplay({ teamIdentifier: 'not set' })),
    ).toMatchObject({
      ok: false,
      reason: 'team-identifier-missing',
    });
    expect(
      await verifyWith(
        0,
        codesignDisplay({ authority: 'Developer ID Application: Other (TEAM999999)' }),
        SAMPLE_IDENTITY,
      ),
    ).toMatchObject({
      ok: false,
      reason: 'authority-mismatch',
    });
    expect(
      await verifyWith(
        0,
        codesignDisplay({
          authority: SAMPLE_IDENTITY,
          teamIdentifier: 'TEAM999999',
        }),
      ),
    ).toMatchObject({
      ok: false,
      reason: 'team-identifier-mismatch',
    });
    expect(
      await verifyWith(
        0,
        codesignDisplay({
          authority: 'Developer ID Application: Missing Team',
          teamIdentifier: 'TEAM123456',
        }),
      ),
    ).toMatchObject({
      ok: false,
      reason: 'authority-not-developer-id',
    });
  });

  test('an identity given as a fingerprint is held to the certificate that signed, not to its name', async () => {
    const signingCertificate = Buffer.from('the certificate that signed the bundle');
    const fingerprint = createHash('sha1').update(signingCertificate).digest('hex');
    const renewedFingerprint = createHash('sha1')
      .update('another certificate of the same name')
      .digest('hex');
    const verifyWith = (
      expectedIdentity: string,
      extract: (prefix: string) => Promise<number>,
    ) =>
      verifySignedBundle({
        bundlePath: '/Users/example-user/.local/libexec/StitchDevKit Service.app',
        expectedIdentifier: DEVKIT_BUNDLE_IDENTIFIER,
        expectedIdentity,
        run: async (command) => {
          const extraction = command.argv.find((argument) =>
            argument.startsWith('--extract-certificates='),
          );
          if (extraction !== undefined)
            return fakeCommandOutcome({
              exitCode: await extract(extraction.slice(extraction.indexOf('=') + 1)),
            });
          return fakeCommandOutcome({ exitCode: 0, stderr: codesignDisplay() });
        },
      });
    const writesLeaf = async (prefix: string) => {
      await writeFile(`${prefix}0`, signingCertificate);
      await writeFile(`${prefix}1`, 'an intermediate authority');
      return 0;
    };

    expect(await verifyWith(fingerprint, writesLeaf)).toMatchObject({ ok: true });
    /* The form `security find-identity` prints. */
    expect(await verifyWith(fingerprint.toUpperCase(), writesLeaf)).toMatchObject({
      ok: true,
    });
    /* One name, another certificate: the name alone would have passed. */
    expect(await verifyWith(renewedFingerprint, writesLeaf)).toMatchObject({
      ok: false,
      reason: 'certificate-mismatch',
    });
    /* A signature that gives no certificate up is not the one asked for. */
    expect(await verifyWith(fingerprint, async () => 0)).toMatchObject({
      ok: false,
      reason: 'certificate-mismatch',
    });
    expect(await verifyWith(fingerprint, async () => 1)).toMatchObject({
      ok: false,
      reason: 'certificate-mismatch',
    });
  });
});

describe('ensureSignedBundle idempotence, atomic swap, rollback and Info.json cleanup', () => {
  test('installs once, stays current without changing CDHash, supports --force, rolls back failed post-swap, and cleans Info.json', async () => {
    const home = await tempRoot('devkit-bundle-home-');
    const paths = devkitBundlePaths(home);
    let signCount = 0;
    let lsregisterCount = 0;
    let swapCount = 0;
    let currentCdHash = '1111111111111111111111111111111111111111';
    let failPostSwapVerify = false;
    let failPlutil = false;
    let verifyCalls = 0;
    const stagedPathsSeen: string[] = [];

    const runMock: typeof runFiniteCommand = async (command) => {
      const exe = command.argv[0] ?? '';
      if (exe === 'cc' || exe === '/usr/bin/clang') {
        const compiled = await runProcess(command.argv, process.cwd());
        return fakeCommandOutcome({
          exitCode: compiled.exitCode,
          stdout: compiled.stdout,
          stderr: compiled.stderr,
        });
      }
      if (exe === '/usr/bin/plutil') {
        if (failPlutil)
          return fakeCommandOutcome({ exitCode: 1, stderr: 'plutil failure' });
        const outIndex = command.argv.indexOf('-o');
        const outPlist = command.argv[outIndex + 1] ?? '';
        const srcJson = command.argv.at(-1) ?? '';
        await convertJsonToXmlPlist(srcJson, outPlist);
        return fakeCommandOutcome({ exitCode: 0 });
      }
      if (exe === '/usr/bin/codesign') {
        if (command.argv.includes('--sign')) {
          signCount += 1;
          const target = command.argv.at(-1) ?? '';
          stagedPathsSeen.push(target);
          currentCdHash = `${String(signCount).padStart(2, '0')}${'a'.repeat(38)}`;
          return fakeCommandOutcome({ exitCode: 0 });
        }
        if (command.argv.includes('--verify')) {
          verifyCalls += 1;
          const target = command.argv.at(-1) ?? '';
          if (failPostSwapVerify && target === paths.bundlePath) {
            return fakeCommandOutcome({ exitCode: 1, stderr: 'corrupted after swap' });
          }
          return fakeCommandOutcome({ exitCode: 0 });
        }
        return fakeCommandOutcome({
          exitCode: 0,
          stderr: codesignDisplay({ cdHash: currentCdHash }),
        });
      }
      if (exe.endsWith('/lsregister')) {
        if (command.argv[1] === '-f') {
          expect(command.argv.slice(1)).toEqual(['-f', paths.bundlePath]);
          lsregisterCount += 1;
        } else {
          expect(command.argv[1]).toBe('-u');
        }
        return fakeCommandOutcome({ exitCode: 0 });
      }
      throw new Error(`unexpected command in test: ${command.argv.join(' ')}`);
    };

    const swapMock = async (stagingPath: string, targetPath: string) => {
      swapCount += 1;
      await swapViaTemp(stagingPath, targetPath);
    };

    // 1. Non-darwin platform fails closed.
    await expect(
      ensureSignedBundle({
        homeDirectory: home,
        platform: 'linux',
        signingIdentity: SAMPLE_IDENTITY,
        run: runMock,
      }),
    ).rejects.toThrow('macos-bundle-requires-darwin');

    // 2. First install builds real C launcher + AppIcon.icns + Info.plist via plutil.
    const first = await ensureSignedBundle({
      homeDirectory: home,
      platform: 'darwin',
      signingIdentity: SAMPLE_IDENTITY,
      compiler: 'cc',
      run: runMock,
      swapDirectories: swapMock,
    });
    expect(first.state).toBe('installed');
    expect(first.cdHash).toBe(`01${'a'.repeat(38)}`);
    expect(signCount).toBe(1);
    expect(lsregisterCount).toBe(1);
    /* Staging happens outside LaunchServices-watched ~/Applications under ~/Library/Caches/<id>/install.noindex. */
    expect(stagedPathsSeen[0]).toContain(
      path.join('Library', 'Caches', DEVKIT_BUNDLE_IDENTIFIER, 'install.noindex'),
    );
    expect(stagedPathsSeen[0]?.startsWith(path.dirname(paths.bundlePath))).toBe(false);

    // Verify Info.plist parses via plistlib and has required keys; Info.json was cleaned up.
    const parsedPlist = await runProcess(
      [
        'python3',
        '-c',
        'import plistlib,json,sys; print(json.dumps(plistlib.load(open(sys.argv[1],"rb"))))',
        paths.infoPlistPath,
      ],
      process.cwd(),
    );
    expect(parsedPlist.exitCode).toBe(0);
    const info = JSON.parse(parsedPlist.stdout);
    expect(info.CFBundleIdentifier).toBe(DEVKIT_BUNDLE_IDENTIFIER);
    expect(info.CFBundleExecutable).toBe(DEVKIT_BUNDLE_EXECUTABLE);
    expect(info.CFBundleIconFile).toBe('AppIcon');
    expect(info.LSBackgroundOnly).toBe(true);
    expect(info.NSLocalNetworkUsageDescription).toContain('StitchDevKit');
    const contentsEntries = await readdir(paths.contentsPath);
    expect(contentsEntries.some((entry) => entry.endsWith('.Info.json'))).toBe(false);

    // 3. Second call without force is idempotent: state='current', same CDHash, no re-sign or lsregister.
    const second = await ensureSignedBundle({
      homeDirectory: home,
      platform: 'darwin',
      signingIdentity: SAMPLE_IDENTITY,
      compiler: 'cc',
      run: runMock,
      swapDirectories: swapMock,
    });
    expect(second.state).toBe('current');
    expect(second.cdHash).toBe(first.cdHash);
    expect(signCount).toBe(1);
    expect(lsregisterCount).toBe(1);
    expect(swapCount).toBe(0);

    // 3b. A bundle shared by projects on different DevKit versions: a later one stays, others are replaced.
    const ensureAgain = (choosesBuild = false) =>
      ensureSignedBundle({
        homeDirectory: home,
        choosesBuild,
        platform: 'darwin',
        signingIdentity: SAMPLE_IDENTITY,
        compiler: 'cc',
        run: runMock,
        swapDirectories: swapMock,
      });
    const installedPlist = await readFile(paths.infoPlistPath, 'utf8');
    const rewritePlist = (key: string, value: string) =>
      writeFile(
        paths.infoPlistPath,
        installedPlist.replace(
          new RegExp(`(<key>${key}</key>\\s*<string>)[^<]*`),
          `$1${value}`,
        ),
      );
    /* What every DevKit that installs bundle 1.0.0 compares with, so it leaves this bundle in place. */
    expect(info.DevkitBundleDigest).toBe(
      '41f11c849a21cf18d1303dba721fc772bb5c5aeecac8c30474b7824d4a29467e',
    );
    await rewritePlist('CFBundleVersion', '99.0.0');
    expect((await ensureAgain()).state).toBe('current');
    expect(signCount).toBe(1);
    const replaced: ReadonlyArray<readonly [key: string, value: string]> = [
      ['CFBundleVersion', '1.0.0'],
      ['CFBundleVersion', 'unreadable'],
      ['DevkitBundleSpecDigest', '0'.repeat(64)],
    ];
    for (const [key, value] of replaced) {
      await rewritePlist(key, value);
      expect((await ensureAgain()).state).toBe('installed');
      expect(await readFile(paths.infoPlistPath, 'utf8')).toBe(installedPlist);
    }
    expect(signCount).toBe(4);
    /* A release of the same version stands: a project built from a tree leaves it, the node's own installation does not. */
    expect(info.DevkitBundleBuild).toBe('tree');
    const release = installedPlist
      .replace(/(<key>DevkitBundleBuild<\/key>\s*<string>)[^<]*/, '$1release')
      .replace(
        /(<key>DevkitBundleSpecDigest<\/key>\s*<string>)[^<]*/,
        `$1${'0'.repeat(64)}`,
      );
    await writeFile(paths.infoPlistPath, release);
    expect((await ensureAgain()).state).toBe('current');
    expect((await ensureAgain(true)).state).toBe('installed');
    expect(await readFile(paths.infoPlistPath, 'utf8')).toBe(installedPlist);
    expect(signCount).toBe(5);
    signCount = 1;
    lsregisterCount = 1;
    swapCount = 0;

    // 4. Ad-hoc identity still fails closed even when bundle is already installed.
    await expect(
      ensureSignedBundle({
        homeDirectory: home,
        platform: 'darwin',
        signingIdentity: '-',
        compiler: 'cc',
        run: runMock,
      }),
    ).rejects.toThrow('adhoc-signing-forbidden');

    // 5. Force rebuild swaps atomically through *.install.noindex and updates CDHash.
    const forced = await ensureSignedBundle({
      homeDirectory: home,
      platform: 'darwin',
      signingIdentity: SAMPLE_IDENTITY,
      force: true,
      compiler: 'cc',
      run: runMock,
      swapDirectories: swapMock,
    });
    expect(forced.state).toBe('installed');
    expect(forced.cdHash).toBe(`02${'a'.repeat(38)}`);
    expect(swapCount).toBe(1);
    expect(lsregisterCount).toBe(2);

    // 6. Post-swap verification failure rolls back to previous bundle and cleans staging.
    const markerFile = path.join(paths.contentsPath, 'previous-marker');
    await writeFile(markerFile, 'preserved');
    failPostSwapVerify = true;
    await expect(
      ensureSignedBundle({
        homeDirectory: home,
        platform: 'darwin',
        signingIdentity: SAMPLE_IDENTITY,
        force: true,
        compiler: 'cc',
        run: runMock,
        swapDirectories: swapMock,
      }),
    ).rejects.toThrow('codesign-verify-failed');
    failPostSwapVerify = false;
    expect(swapCount).toBe(3); // swap in + rollback swap back
    expect(await readFile(markerFile, 'utf8')).toBe('preserved');
    const cacheStagingRoot = path.join(
      home,
      'Library',
      'Caches',
      DEVKIT_BUNDLE_IDENTIFIER,
      'install.noindex',
    );
    expect(await Bun.file(cacheStagingRoot).exists()).toBe(false);
    const appDirEntries = await readdir(path.dirname(paths.bundlePath));
    expect(appDirEntries.some((entry) => entry.endsWith('.install.noindex'))).toBe(false);

    // 7. plutil failure cleans up temporary Info.json and staging directory via try/finally.
    failPlutil = true;
    await expect(
      ensureSignedBundle({
        homeDirectory: home,
        platform: 'darwin',
        signingIdentity: SAMPLE_IDENTITY,
        force: true,
        compiler: 'cc',
        run: runMock,
        swapDirectories: swapMock,
      }),
    ).rejects.toThrow('bundle-info-plist-failed');
    failPlutil = false;
    expect(
      (await readdir(path.dirname(paths.bundlePath))).some((entry) =>
        entry.endsWith('.install.noindex'),
      ),
    ).toBe(false);
    expect(verifyCalls).toBeGreaterThan(0);
  });

  test('validates DEVKIT_SIGNING_IDENTITY before fast-path, rotates on new env identity, rolls back on lsregister failure, and preserves staging when rollback swap fails', async () => {
    const home = await tempRoot('devkit-bundle-edge-');
    const paths = devkitBundlePaths(home);
    const rotatedIdentity = 'Developer ID Application: Rotated Corp (TEAM999999)';
    let signedAuthority = SAMPLE_IDENTITY;
    let signedTeam = 'TEAM123456';
    let signCount = 0;
    let failLsregister = false;
    let failPostSwapVerify = false;
    let failRollbackSwap = false;

    const lsregisterLog: string[][] = [];
    const runMock: typeof runFiniteCommand = async (command) => {
      const exe = command.argv[0] ?? '';
      if (exe === 'cc' || exe === '/usr/bin/clang') {
        const compiled = await runProcess(command.argv, process.cwd());
        return fakeCommandOutcome({
          exitCode: compiled.exitCode,
          stdout: compiled.stdout,
          stderr: compiled.stderr,
        });
      }
      if (exe === '/usr/bin/plutil') {
        const outIndex = command.argv.indexOf('-o');
        const outPlist = command.argv[outIndex + 1] ?? '';
        const srcJson = command.argv.at(-1) ?? '';
        await convertJsonToXmlPlist(srcJson, outPlist);
        return fakeCommandOutcome({ exitCode: 0 });
      }
      if (exe === '/usr/bin/codesign') {
        if (command.argv.includes('--sign')) {
          signCount += 1;
          const identityIndex = command.argv.indexOf('--sign');
          const requested = command.argv[identityIndex + 1] ?? SAMPLE_IDENTITY;
          signedAuthority = requested;
          signedTeam = /\(([A-Z0-9]{10})\)$/.exec(requested)?.[1] ?? 'TEAM123456';
          return fakeCommandOutcome({ exitCode: 0 });
        }
        if (command.argv.includes('--verify')) {
          const target = command.argv.at(-1) ?? '';
          if (failPostSwapVerify && target === paths.bundlePath) {
            return fakeCommandOutcome({ exitCode: 1, stderr: 'post-swap verify failed' });
          }
          return fakeCommandOutcome({ exitCode: 0 });
        }
        return fakeCommandOutcome({
          exitCode: 0,
          stderr: codesignDisplay({
            authority: signedAuthority,
            teamIdentifier: signedTeam,
            cdHash: `${String(signCount).padStart(2, '0')}${'b'.repeat(38)}`,
          }),
        });
      }
      if (exe.endsWith('/lsregister')) {
        lsregisterLog.push([...command.argv.slice(1)]);
        if (failLsregister && command.argv[1] === '-f') {
          return fakeCommandOutcome({ exitCode: 1, stderr: 'lsregister unavailable' });
        }
        return fakeCommandOutcome({ exitCode: 0 });
      }
      throw new Error(`unexpected command in test: ${command.argv.join(' ')}`);
    };

    let swapCalls = 0;
    const swapMock = async (stagingPath: string, targetPath: string) => {
      swapCalls += 1;
      if (failRollbackSwap && swapCalls % 2 === 0) {
        throw new MacosBundleError('bundle-swap-failed', 'simulated rollback swap EIO');
      }
      await swapViaTemp(stagingPath, targetPath);
    };

    // 1. Fresh install surfaces lsregister -f failure as lsregister-failed after unregistering staging.
    failLsregister = true;
    await expect(
      ensureSignedBundle({
        homeDirectory: home,
        platform: 'darwin',
        env: { DEVKIT_SIGNING_IDENTITY: SAMPLE_IDENTITY },
        compiler: 'cc',
        run: runMock,
        swapDirectories: swapMock,
      }),
    ).rejects.toThrow('lsregister-failed');
    failLsregister = false;
    expect(lsregisterLog.some((args) => args[0] === '-u')).toBe(true);

    // 2. Subsequent force install succeeds with ordered lsregister -u (displaced) before lsregister -f.
    lsregisterLog.length = 0;
    const installed = await ensureSignedBundle({
      homeDirectory: home,
      platform: 'darwin',
      env: { DEVKIT_SIGNING_IDENTITY: SAMPLE_IDENTITY },
      force: true,
      compiler: 'cc',
      run: runMock,
      swapDirectories: swapMock,
    });
    expect(installed.state).toBe('installed');
    expect(installed.authority).toBe(SAMPLE_IDENTITY);
    const registerIndex = lsregisterLog.findIndex(
      (args) => args[0] === '-f' && args[1] === paths.bundlePath,
    );
    expect(registerIndex).toBeGreaterThan(0);
    expect(
      lsregisterLog
        .slice(0, registerIndex)
        .some(
          (args) =>
            args[0] === '-u' &&
            args[1]?.includes(
              path.join('Library', 'Caches', DEVKIT_BUNDLE_IDENTIFIER, 'install.noindex'),
            ),
        ),
    ).toBe(true);

    // 3. Ad-hoc or empty DEVKIT_SIGNING_IDENTITY in env fails closed even on already-installed bundle.
    for (const badEnv of ['-', '']) {
      await expect(
        ensureSignedBundle({
          homeDirectory: home,
          platform: 'darwin',
          env: { DEVKIT_SIGNING_IDENTITY: badEnv },
          compiler: 'cc',
          run: runMock,
          swapDirectories: swapMock,
        }),
      ).rejects.toThrow('adhoc-signing-forbidden');
    }

    // 4. Rotating to a new Developer ID via env re-signs without --force and cleans legacy ~/Applications stagings after lsregister -u.
    const legacyStaging = path.join(
      home,
      'Applications/.StitchDevKit.app.legacy.install.noindex',
    );
    await mkdir(legacyStaging, { recursive: true });
    lsregisterLog.length = 0;
    const rotated = await ensureSignedBundle({
      homeDirectory: home,
      platform: 'darwin',
      env: { DEVKIT_SIGNING_IDENTITY: rotatedIdentity },
      compiler: 'cc',
      run: runMock,
      swapDirectories: swapMock,
    });
    expect(rotated.state).toBe('installed');
    expect(rotated.authority).toBe(rotatedIdentity);
    expect(rotated.teamIdentifier).toBe('TEAM999999');
    expect(
      lsregisterLog.some((args) => args[0] === '-u' && args[1] === legacyStaging),
    ).toBe(true);
    expect(
      (await readdir(path.dirname(paths.bundlePath))).some((entry) =>
        entry.endsWith('.install.noindex'),
      ),
    ).toBe(false);

    // 5. Post-swap verification failure rolls back to previous working bundle and restores its LaunchServices registration.
    const upgradeMarker = path.join(paths.contentsPath, 'working-bundle-marker');
    await writeFile(upgradeMarker, 'keep-me');
    failPostSwapVerify = true;
    await expect(
      ensureSignedBundle({
        homeDirectory: home,
        platform: 'darwin',
        env: { DEVKIT_SIGNING_IDENTITY: rotatedIdentity },
        force: true,
        compiler: 'cc',
        run: runMock,
        swapDirectories: swapMock,
      }),
    ).rejects.toThrow('codesign-verify-failed');
    failPostSwapVerify = false;
    expect(await readFile(upgradeMarker, 'utf8')).toBe('keep-me');

    // 6. When rollback swap itself fails, StitchKit preserves the previous working bundle under caches staging with a RECOVERY marker and refuses subsequent installs until cleared.
    swapCalls = 0;
    failPostSwapVerify = true;
    failRollbackSwap = true;
    await expect(
      ensureSignedBundle({
        homeDirectory: home,
        platform: 'darwin',
        env: { DEVKIT_SIGNING_IDENTITY: rotatedIdentity },
        force: true,
        compiler: 'cc',
        run: runMock,
        swapDirectories: swapMock,
      }),
    ).rejects.toMatchObject({
      code: 'bundle-rollback-failed',
      message: expect.stringMatching(
        /post-swap verification failed[\s\S]*install\.noindex/,
      ),
    });
    failPostSwapVerify = false;
    failRollbackSwap = false;
    const cacheStagingRoot = path.join(
      home,
      'Library',
      'Caches',
      DEVKIT_BUNDLE_IDENTIFIER,
      'install.noindex',
    );
    const preservedWorkDirs = await readdir(cacheStagingRoot);
    expect(preservedWorkDirs).toHaveLength(1);
    const preservedDir = path.join(cacheStagingRoot, preservedWorkDirs[0] ?? '');
    expect(await Bun.file(path.join(preservedDir, 'RECOVERY')).exists()).toBe(true);
    const preservedMarker = path.join(
      preservedDir,
      path.basename(paths.bundlePath),
      'Contents',
      'working-bundle-marker',
    );
    expect(await readFile(preservedMarker, 'utf8')).toBe('keep-me');

    // Subsequent run refuses while RECOVERY marker is present; clearing the marker allows recovery install.
    await expect(
      ensureSignedBundle({
        homeDirectory: home,
        platform: 'darwin',
        env: { DEVKIT_SIGNING_IDENTITY: rotatedIdentity },
        force: true,
        compiler: 'cc',
        run: runMock,
        swapDirectories: swapMock,
      }),
    ).rejects.toThrow(/RECOVERY/);
    await rm(cacheStagingRoot, { recursive: true, force: true });
    swapCalls = 0;
    const recovered = await ensureSignedBundle({
      homeDirectory: home,
      platform: 'darwin',
      env: { DEVKIT_SIGNING_IDENTITY: rotatedIdentity },
      force: true,
      compiler: 'cc',
      run: runMock,
      swapDirectories: swapMock,
    });
    expect(recovered.state).toBe('installed');
  });
});

describe('Darwin wrapped-launcher self-checks and CLI options', () => {
  test('darwinProcessTable exempts the signed launcher and its immediate resident child, not grandchildren', async () => {
    const libraryRoot =
      '/Users/example-user/Library/Application Support/StitchDevKit/apps/bin';
    const launcher =
      '/Users/example-user/.local/libexec/StitchDevKit Service.app/Contents/MacOS/stitchdevkit-launcher';
    const previousBinary = `${libraryRoot}/0.285.0/stitchdevkit-node`;
    const table = darwinProcessTable({
      list: async () =>
        [
          ` 100     1 ${launcher}`,
          ` 101   100 ${previousBinary}`,
          ` 102   101 ${previousBinary}`,
        ].join('\n'),
      listArguments: async () =>
        [
          ` 100 ${launcher} ${libraryRoot}/0.285.0/node-read-service`,
          ` 101 ${libraryRoot}/0.285.0/node-read-service`,
          ` 102 ${libraryRoot}/0.285.0/node-workload-run`,
        ].join('\n'),
      residentPid: async () => 100,
      resolve: async (file) => file,
    });
    const writers = await readPreviousGenerationWriters({
      libraryRoot,
      targetVersion: '0.286.0',
      processTable: table,
      selfPid: 999,
    });
    expect(writers.map((record) => record.pid)).toEqual([102]);
  });

  test('waitForResidentReader verifies wrapped child PID via parent PID and rejects unrelated child', async () => {
    await waitForResidentReader({
      socketPath: '/tmp/unused.sock',
      pid: 500,
      wrapped: true,
      prove: async () => ({ candidateSha256: null, pid: 501 }),
      readParentPid: async (child) => (child === 501 ? 500 : null),
      alive: () => true,
      windowMs: 0,
    });

    await expect(
      waitForResidentReader({
        socketPath: '/tmp/unused.sock',
        pid: 500,
        wrapped: true,
        prove: async () => ({ candidateSha256: null, pid: 777 }),
        readParentPid: async () => 1,
        alive: () => true,
        windowMs: 0,
      }),
    ).rejects.toThrow('resident-reader-not-ready');
  });

  test('parseHostAppsInstallOptions accepts --signing-identity and --force-bundle', () => {
    const parsed = parseHostAppsInstallOptions([
      '--signing-identity',
      SAMPLE_IDENTITY,
      '--force-bundle',
    ]);
    expect(parsed.signingIdentity).toBe(SAMPLE_IDENTITY);
    expect(parsed.forceBundle).toBe(true);

    const emptyIdentity = parseHostAppsInstallOptions(['--signing-identity', '']);
    expect(emptyIdentity.signingIdentity).toBe('');
  });

  test('nodeUpdateChildEnvironment forwards XPC_SERVICE_NAME and DEVKIT_SIGNING_IDENTITY when set', () => {
    const forwarded = nodeUpdateChildEnvironment({
      targetRoot: '/',
      homeDirectory: '/Users/example-user',
      env: {
        XPC_SERVICE_NAME: 'com.stitchdevkit.surface-update',
        DEVKIT_SIGNING_IDENTITY: SAMPLE_IDENTITY,
      },
    });
    expect(forwarded.XPC_SERVICE_NAME).toBe('com.stitchdevkit.surface-update');
    expect(forwarded.DEVKIT_SIGNING_IDENTITY).toBe(SAMPLE_IDENTITY);

    const absent = nodeUpdateChildEnvironment({
      targetRoot: '/',
      env: {},
    });
    expect(absent.XPC_SERVICE_NAME).toBeUndefined();
    expect(absent.DEVKIT_SIGNING_IDENTITY).toBeUndefined();
  });
});
