import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, readdir, stat, symlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { absentPath, temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { stageBundleBuild } from '../src/desktop-dev/bundle-stage.ts';
import {
  type DesktopDevStackInput,
  defineDesktopDevStack,
} from '../src/desktop-dev/contract.ts';
import { DevLogWriter } from '../src/desktop-dev/log-writer.ts';
import { inspectBuildActivity, readLogTail } from '../src/desktop-dev/readiness.ts';
import {
  findSocketListener,
  parseSocketListenerFromLsof,
} from '../src/desktop-dev/single-instance.ts';

const tempRoot = temporaryRoots();

describe('desktop-dev exact modes, idempotent close, codesign order, and socket canonicalization', () => {
  test('events and DevLogWriter enforce exact modes under umask 0o777 and double close is idempotent', async () => {
    const root = await tempRoot('desktop-dev-umask-');
    const desktopDevIndex = path.resolve(import.meta.dir, '../src/desktop-dev/index.ts');
    const probeScript = path.join(root, 'umask-probe.ts');
    const eventsDir = path.join(root, 'nested', 'events');
    const logFile = path.join(root, 'nested-logs', 'sub', 'dev.log');

    await writeFile(
      probeScript,
      [
        `import { createDevEventJournal, DevLogWriter } from ${JSON.stringify(desktopDevIndex)};`,
        'process.umask(0o777);',
        `const journal = createDevEventJournal(${JSON.stringify(eventsDir)}, { now: () => new Date('2026-06-15T12:00:00.000Z') });`,
        `journal.record({ type: 'service_started', lineageId: 'dev:stack', attemptId: 'a1', attemptOrdinal: 0, recovery: 'none', stage: 'owner', code: 'DEV_STACK_STARTED' });`,
        `const writer = new DevLogWriter(${JSON.stringify(logFile)}, { maxBytes: 16, now: () => new Date('2026-06-15T12:00:00.000Z') });`,
        `writer.write('0123456789abcdef!\\n');`,
        `writer.write('triggers-rotation\\n');`,
        'writer.close();',
        'writer.close();',
      ].join('\n'),
    );

    const outcome = await runProcess([process.execPath, probeScript], root);
    expect(outcome.exitCode, outcome.stderr).toBe(0);

    expect((await stat(eventsDir)).mode & 0o777).toBe(0o700);
    expect((await stat(path.join(eventsDir, 'dev-2026-06-15.jsonl'))).mode & 0o777).toBe(
      0o600,
    );
    expect((await stat(path.dirname(logFile))).mode & 0o777).toBe(0o700);
    expect((await stat(logFile)).mode & 0o777).toBe(0o600);
    const logDirEntries = await readdir(path.dirname(logFile));
    const gzArchives = logDirEntries.filter((name) => name.endsWith('.gz'));
    expect(gzArchives).toHaveLength(1);
    expect(
      (await stat(path.join(path.dirname(logFile), gzArchives[0] ?? ''))).mode & 0o777,
    ).toBe(0o600);

    // Double close() in-process is idempotent and never throws EBADF.
    const directLog = path.join(root, 'direct.log');
    const directWriter = new DevLogWriter(directLog);
    directWriter.write('hello\n');
    directWriter.close();
    expect(() => directWriter.close()).not.toThrow();
  });

  test('stageBundleBuild signs copied extraBinaries inside-out without entitlements when signingIdentity is not ad-hoc', async () => {
    const root = await tempRoot('desktop-dev-codesign-order-');
    const binPath = path.join(root, 'studio-bin');
    const helperA = path.join(root, 'helper-a');
    const helperB = path.join(root, 'helper-b');
    await writeFile(binPath, 'main-bin');
    await writeFile(helperA, 'helper-a-bin');
    await writeFile(helperB, 'helper-b-bin');

    const baseStack: DesktopDevStackInput = {
      repositoryRoot: root,
      logDirectory: path.join(root, 'logs'),
      appDataDirectory: path.join(root, 'data'),
      viteUrl: 'http://127.0.0.1:5173',
      viteCommand: ['bun', 'vite'],
      appCommand: ['bun', 'dev'],
      bundleId: 'com.example.studio.dev',
      binaryName: 'studio-bin',
      productName: 'Studio Dev',
      ownerCommandMatcher: /\/owner\.ts$/u,
      entitlementsPath: path.join(root, 'entitlements.plist'),
      extraBinaries: [
        { sourcePath: helperA, bundleName: 'helper-a' },
        { sourcePath: path.join(root, 'missing-opt'), bundleName: 'opt', optional: true },
        { sourcePath: helperB, bundleName: 'helper-b' },
      ],
      restartGate: { sealDirectory: path.join(root, 'seals') },
      manager: {
        kind: 'launchd',
        label: 'com.example.studio.dev',
        plistPath: path.join(root, 'com.example.studio.dev.plist'),
      },
    };

    const signedStack = defineDesktopDevStack({
      ...baseStack,
      signingIdentity: 'Apple Development: Example Dev (TEAM123)',
    });
    const stagedPath = path.join(root, 'Signed.app.staged');
    const signCalls: Array<{
      readonly bundlePath: string;
      readonly identity: string;
      readonly entitlementsPath?: string;
    }> = [];
    await stageBundleBuild(signedStack, binPath, stagedPath, {
      extractEmbeddedPlist: async (_b, plist) => {
        await writeFile(plist, '<plist/>');
      },
      convertPlistToXml: async () => undefined,
      setPlistString: async () => undefined,
      setPlistBool: async () => undefined,
      mergePlistUrlTypes: async () => undefined,
      codesignBundle: async (call) => {
        signCalls.push(call);
      },
    });
    expect(signCalls).toEqual([
      {
        bundlePath: path.join(stagedPath, 'Contents', 'MacOS', 'helper-a'),
        identity: 'Apple Development: Example Dev (TEAM123)',
      },
      {
        bundlePath: path.join(stagedPath, 'Contents', 'MacOS', 'helper-b'),
        identity: 'Apple Development: Example Dev (TEAM123)',
      },
      {
        bundlePath: stagedPath,
        identity: 'Apple Development: Example Dev (TEAM123)',
        entitlementsPath: path.join(root, 'entitlements.plist'),
      },
    ]);

    // Ad-hoc '-' signing only signs the outer bundle.
    const adhocStack = defineDesktopDevStack({ ...baseStack, signingIdentity: '-' });
    const adhocCalls: string[] = [];
    const adhocStaged = path.join(root, 'Adhoc.app.staged');
    await stageBundleBuild(adhocStack, binPath, adhocStaged, {
      extractEmbeddedPlist: async (_b, plist) => {
        await writeFile(plist, '<plist/>');
      },
      convertPlistToXml: async () => undefined,
      setPlistString: async () => undefined,
      setPlistBool: async () => undefined,
      mergePlistUrlTypes: async () => undefined,
      codesignBundle: async ({ bundlePath }) => {
        adhocCalls.push(bundlePath);
      },
    });
    expect(adhocCalls).toEqual([adhocStaged]);
  });

  test('single-instance socket matching handles /tmp vs /private/tmp and symlinked parent directories', async () => {
    expect(
      parseSocketListenerFromLsof(
        'p5150\nn/private/tmp/com_example_app_si.sock type=STREAM\n',
        '/tmp/com_example_app_si.sock',
      ),
    ).toBe(5150);
    expect(
      parseSocketListenerFromLsof(
        'p5151\nn/tmp/com_example_app_si.sock type=STREAM\n',
        '/private/tmp/com_example_app_si.sock',
      ),
    ).toBe(5151);

    const base = await tempRoot.forSockets('si-canon-');
    const realDir = path.join(base, 'real');
    const linkDir = path.join(base, 'link');
    await mkdir(realDir, { recursive: true });
    await symlink(realDir, linkDir);

    const realSocket = path.join(realDir, 'app.sock');
    const linkSocket = path.join(linkDir, 'app.sock');
    const server = net.createServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(realSocket, () => resolve());
    });
    try {
      expect(await findSocketListener(linkSocket)).toBe(process.pid);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // Absent socket under a symlinked parent dir still canonicalizes via parent realpath fallback.
    const absentLinkSocket = path.join(linkDir, 'not-created.sock');
    const absentRealSocket = path.join(realDir, 'not-created.sock');
    expect(
      await findSocketListener(absentLinkSocket, {
        runLsof: async () => ({
          exitCode: 0,
          stdout: `p9001\nn${absentRealSocket} type=STREAM\n`,
          stderr: '',
        }),
      }),
    ).toBe(9001);
  });

  test('queryLockHolders passes -nP to lsof and fails closed on non-empty stderr while readLogTail streams large files backwards', async () => {
    const root = await tempRoot('desktop-dev-readiness-hardening-');
    const lockFile = path.join(root, '.cargo-lock');
    const binDir = path.join(root, 'fake-bin');
    const argvLog = path.join(root, 'lsof-argv.txt');
    await mkdir(binDir, { recursive: true });
    await writeFile(lockFile, 'lock');

    const lsofShim = path.join(binDir, 'lsof');
    await writeFile(
      lsofShim,
      [
        '#!/bin/bash',
        `printf '%s\\n' "$*" > ${JSON.stringify(argvLog)}`,
        'if [[ "$FAKE_LSOF_MODE" == "fail" ]]; then echo "lsof: permission denied" >&2; exit 1; fi',
        'if [[ "$FAKE_LSOF_MODE" == "empty" ]]; then exit 1; fi',
        'printf "p4242\\n"',
      ].join('\n'),
    );
    await chmod(lsofShim, 0o755);
    const baseEnv = { ...Bun.env, PATH: `${binDir}:${Bun.env.PATH ?? ''}` };

    const held = await inspectBuildActivity({
      groupFile: absentPath(root, 'no-group.json'),
      cargoLockFiles: [lockFile],
      env: { ...baseEnv, FAKE_LSOF_MODE: 'ok' },
    });
    expect(held).toMatchObject({ kind: 'cargo-lock', holderPids: [4242] });
    expect(await Bun.file(argvLog).text()).toContain('-w -nP -F p --');

    const unheld = await inspectBuildActivity({
      groupFile: absentPath(root, 'no-group.json'),
      cargoLockFiles: [lockFile],
      env: { ...baseEnv, FAKE_LSOF_MODE: 'empty' },
    });
    expect(unheld).toEqual({ kind: 'idle' });

    await expect(
      inspectBuildActivity({
        groupFile: absentPath(root, 'no-group.json'),
        cargoLockFiles: [lockFile],
        env: { ...baseEnv, FAKE_LSOF_MODE: 'fail' },
      }),
    ).rejects.toThrow('lsof failed inspecting lock files');

    // readLogTail reads multi-chunk large file (> 64 KiB) with UTF-8 and preserves exact trailing-newline slice semantics.
    const largeLog = path.join(root, 'large.log');
    const rows = Array.from(
      { length: 2_000 },
      (_, index) => `line-${String(index).padStart(4, '0')} — payload ${'x'.repeat(40)}`,
    );
    const withTrailing = `${rows.join('\n')}\n`;
    await writeFile(largeLog, withTrailing);
    expect(await readLogTail(largeLog, 5)).toBe(
      withTrailing.split('\n').slice(-6).join('\n'),
    );

    const noTrailing = rows.join('\n');
    await writeFile(largeLog, noTrailing);
    expect(await readLogTail(largeLog, 5)).toBe(
      noTrailing.split('\n').slice(-5).join('\n'),
    );
    expect(await readLogTail(largeLog, 0)).toBe('');
    expect(await readLogTail(largeLog, -5)).toBe('');

    const emptyLog = path.join(root, 'empty.log');
    await writeFile(emptyLog, '');
    expect(await readLogTail(emptyLog, 5)).toBe('');
  });
});
