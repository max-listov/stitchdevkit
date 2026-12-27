import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  runProcess,
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { listProcessTable } from '../src/desktop-dev/app-process.ts';
import { runDesktopDevBundle } from '../src/desktop-dev/bundle-runner.ts';
import {
  copyFileWithCloneFallback,
  defaultBundleStageToolPorts,
  stageBundleBuild,
} from '../src/desktop-dev/bundle-stage.ts';
import { swapAppBundle } from '../src/desktop-dev/bundle-swap.ts';
import { defineDesktopDevStack } from '../src/desktop-dev/contract.ts';
import { isDesktopDevError } from '../src/desktop-dev/errors.ts';
import { openLogFifo } from '../src/desktop-dev/log-fifo.ts';

const tempRoot = temporaryRoots();

function makeStack(
  root: string,
  overrides: Partial<Parameters<typeof defineDesktopDevStack>[0]> = {},
) {
  return defineDesktopDevStack({
    repositoryRoot: root,
    logDirectory: path.join(root, 'logs'),
    appDataDirectory: path.join(root, 'data'),
    viteUrl: 'http://127.0.0.1:5173',
    viteCommand: ['bun', 'vite'],
    appCommand: [
      'bash',
      '-c',
      'echo owner-child-stdout; echo owner-child-stderr >&2; sleep 30 & wait',
    ],
    bundleId: 'com.example.studio.dev',
    binaryName: 'studio-bin',
    productName: 'Studio Dev',
    ownerCommandMatcher: /\/owner\.ts$/u,
    restartGate: { sealDirectory: path.join(root, 'data', 'restart-seals') },
    manager: {
      kind: 'launchd',
      label: 'com.example.studio.dev',
      plistPath: path.join(root, 'com.example.studio.dev.plist'),
    },
    ...overrides,
  });
}

describe('bundle-swap and bundle-stage', () => {
  test('swapAppBundle swaps atomically, rolls back .previous on commit failure, and never deletes .previous when .app absent', async () => {
    const root = await tempRoot('desktop-dev-swap-');
    const appPath = path.join(root, 'Studio Dev.app');
    const stagedPath = `${appPath}.staged`;
    const previousPath = `${appPath}.previous`;

    // No staged bundle -> no-staged.
    expect(await swapAppBundle(appPath)).toEqual({ status: 'no-staged' });

    // Happy path: live v1 + staged v2 -> live becomes v2, .staged and .previous removed, LaunchServices updated in order.
    const events: string[] = [];
    await mkdir(appPath, { recursive: true });
    await writeFile(path.join(appPath, 'ver'), 'v1');
    await mkdir(stagedPath, { recursive: true });
    await writeFile(path.join(stagedPath, 'ver'), 'v2');
    expect(
      await swapAppBundle(appPath, {
        exists: async (target) => (await stat(target).catch(() => null)) !== null,
        rename: async (from, to) => {
          events.push(`rename:${path.basename(from)}->${path.basename(to)}`);
          await rename(from, to);
        },
        remove: async (target) => {
          events.push(`remove:${path.basename(target)}`);
          await rm(target, { recursive: true, force: true });
        },
        forgetRegistration: async (target) => {
          events.push(`forget:${path.basename(target)}`);
        },
        registerBundle: async (target) => {
          events.push(`register:${path.basename(target)}`);
        },
      }),
    ).toEqual({ status: 'swapped', launchServicesFailures: [] });
    expect(await readFile(path.join(appPath, 'ver'), 'utf8')).toBe('v2');
    expect(await Bun.file(path.join(stagedPath, 'ver')).exists()).toBe(false);
    expect(await Bun.file(path.join(previousPath, 'ver')).exists()).toBe(false);
    expect(events).toEqual([
      'remove:Studio Dev.app.previous',
      'forget:Studio Dev.app',
      'rename:Studio Dev.app->Studio Dev.app.previous',
      'forget:Studio Dev.app.staged',
      'rename:Studio Dev.app.staged->Studio Dev.app',
      'forget:Studio Dev.app.previous',
      'remove:Studio Dev.app.previous',
      'register:Studio Dev.app',
    ]);

    // Commit failure rolls .previous -> .app back, re-registers .app, and leaves .staged intact.
    const rollbackEvents: string[] = [];
    await mkdir(stagedPath, { recursive: true });
    await writeFile(path.join(stagedPath, 'ver'), 'v3');
    const rolled = await swapAppBundle(appPath, {
      exists: async (target) => (await stat(target).catch(() => null)) !== null,
      rename: async (from, to) => {
        if (from === stagedPath && to === appPath) {
          throw new Error('injected commit rename failure');
        }
        await rename(from, to);
      },
      remove: (target) => rm(target, { recursive: true, force: true }),
      forgetRegistration: async (target) => {
        rollbackEvents.push(`forget:${path.basename(target)}`);
      },
      registerBundle: async (target) => {
        rollbackEvents.push(`register:${path.basename(target)}`);
      },
    });
    expect(rolled.status).toBe('rolled-back');
    expect(await readFile(path.join(appPath, 'ver'), 'utf8')).toBe('v2');
    expect(await readFile(path.join(stagedPath, 'ver'), 'utf8')).toBe('v3');
    expect(rollbackEvents).toContain('register:Studio Dev.app');

    // Recovery safety: if .app is absent while .previous still exists and commit fails, .previous is restored!
    await rm(appPath, { recursive: true, force: true });
    await mkdir(previousPath, { recursive: true });
    await writeFile(path.join(previousPath, 'ver'), 'v-recovered');
    const restored = await swapAppBundle(appPath, {
      exists: async (target) => (await stat(target).catch(() => null)) !== null,
      rename: async (from, to) => {
        if (from === stagedPath && to === appPath) {
          throw new Error('commit failed while .app absent');
        }
        await rename(from, to);
      },
      remove: (target) => rm(target, { recursive: true, force: true }),
    });
    expect(restored.status).toBe('rolled-back');
    expect(await readFile(path.join(appPath, 'ver'), 'utf8')).toBe('v-recovered');
  });

  test('copyFileWithCloneFallback and stageBundleBuild stage main binary, extraBinaries, icon, plistMerge, and codesign', async () => {
    const root = await tempRoot('desktop-dev-stage-');
    const binPath = path.join(root, 'studio-bin');
    const helperPath = path.join(root, 'helper-bin');
    const iconPath = path.join(root, 'icon.icns');
    const mergePlist = path.join(root, 'variant.plist');
    await writeFile(binPath, 'binary-v1');
    await writeFile(helperPath, 'helper-v1');
    await writeFile(iconPath, 'icns-bytes');
    await writeFile(mergePlist, '<plist></plist>');

    const copyDest = path.join(root, 'copied-bin');
    await copyFileWithCloneFallback(binPath, copyDest);
    expect(await readFile(copyDest, 'utf8')).toBe('binary-v1');

    const stack = makeStack(root, {
      iconPath,
      plistMerge: mergePlist,
      entitlementsPath: path.join(root, 'entitlements.plist'),
      extraBinaries: [
        { sourcePath: helperPath, bundleName: 'helper-bin' },
        {
          sourcePath: path.join(root, 'optional-missing'),
          bundleName: 'opt',
          optional: true,
        },
      ],
    });
    const stagedPath = path.join(root, 'Studio Dev.app.staged');
    const toolCalls: string[] = [];
    await stageBundleBuild(stack, binPath, stagedPath, {
      extractEmbeddedPlist: async (_bin, plist) => {
        toolCalls.push('segedit');
        await writeFile(plist, '<plist/>');
      },
      convertPlistToXml: async () => {
        toolCalls.push('convert-xml');
      },
      setPlistString: async (_plist, key, value) => {
        toolCalls.push(`str:${key}=${value}`);
      },
      setPlistBool: async (_plist, key, value) => {
        toolCalls.push(`bool:${key}=${String(value)}`);
      },
      mergePlistUrlTypes: async () => {
        toolCalls.push('merge-url-types');
      },
      codesignBundle: async ({ identity, entitlementsPath }) => {
        toolCalls.push(`codesign:${identity}:${entitlementsPath ?? 'none'}`);
      },
    });
    expect(
      await readFile(path.join(stagedPath, 'Contents/MacOS/Studio Dev'), 'utf8'),
    ).toBe('binary-v1');
    expect(
      await readFile(path.join(stagedPath, 'Contents/MacOS/helper-bin'), 'utf8'),
    ).toBe('helper-v1');
    expect(
      await readFile(path.join(stagedPath, 'Contents/Resources/icon.icns'), 'utf8'),
    ).toBe('icns-bytes');
    expect(toolCalls).toContain('segedit');
    expect(toolCalls).toContain('str:CFBundleIdentifier=com.example.studio.dev');
    expect(toolCalls).toContain('str:CFBundleIconFile=icon.icns');
    expect(toolCalls).toContain('bool:NSHighResolutionCapable=true');
    expect(toolCalls).toContain('merge-url-types');
    expect(toolCalls.some((call) => call.startsWith('codesign:-:'))).toBe(true);

    // Exercise defaultBundleStageToolPorts via fake PATH shims (segedit, plutil, codesign).
    const binDir = path.join(root, 'fake-bin');
    const callsLog = path.join(root, 'tool-calls.log');
    await mkdir(binDir, { recursive: true });
    for (const tool of ['segedit', 'plutil', 'codesign', 'open']) {
      const scriptPath = path.join(binDir, tool);
      const body =
        tool === 'segedit'
          ? `#!/bin/bash\necho "segedit $*" >> ${JSON.stringify(callsLog)}\nprintf '<plist/>' > "$5"\n`
          : tool === 'plutil'
            ? `#!/bin/bash\necho "plutil $*" >> ${JSON.stringify(callsLog)}\nif [[ "$1" == "-extract" && "$2" == "CFBundleURLTypes" ]]; then echo "<array/>"; fi\nif [[ "$1" == "-extract" && "$2" == "CFBundleIdentifier" ]]; then echo "com.example.studio.dev"; fi\n`
            : `#!/bin/bash\necho "${tool} $*" >> ${JSON.stringify(callsLog)}\n`;
      await writeFile(scriptPath, body);
      await chmod(scriptPath, 0o755);
    }
    const shimEnv = { ...Bun.env, PATH: `${binDir}:${Bun.env.PATH ?? ''}` };
    const defaultTools = defaultBundleStageToolPorts(shimEnv);
    const shimStaged = path.join(root, 'Shim.app.staged');
    await stageBundleBuild(stack, binPath, shimStaged, defaultTools);
    const loggedTools = await readFile(callsLog, 'utf8');
    expect(loggedTools).toContain('segedit ');
    expect(loggedTools).toContain('plutil -convert xml1');
    expect(loggedTools).toContain('plutil -replace CFBundleURLTypes -xml <array/>');
    expect(loggedTools).toContain('codesign --force --sign -');

    // Also exercise real passthrough executable + default openBundle with FIFO + closed gate + missing bundle + start timeout.
    const ptBin = path.join(root, 'test-suite-runner');
    await writeFile(ptBin, '#!/bin/bash\nexit 0\n');
    await chmod(ptBin, 0o755);
    const realPt = await runDesktopDevBundle(stack, {
      binaryPath: ptBin,
      env: shimEnv,
      installSignalHandlers: false,
    });
    expect(realPt.mode).toBe('passthrough');
    expect(realPt.exitCode).toBe(0);

    // Missing required extraBinary fails staging cleanly.
    const requiredMissingStack = makeStack(root, {
      extraBinaries: [{ sourcePath: path.join(root, 'absent-req'), bundleName: 'req' }],
    });
    await expect(
      stageBundleBuild(
        requiredMissingStack,
        binPath,
        path.join(root, 'bad.staged'),
        defaultTools,
      ),
    ).rejects.toThrow('Required extra binary missing');

    // Closed restart gate keeps existing app alive and returns exitCode 1.
    const appDir = path.join(root, 'Studio Dev.app');
    const execPath = path.join(appDir, 'Contents/MacOS/Studio Dev');
    const closedResult = await runDesktopDevBundle(stack, {
      binaryPath: binPath,
      env: shimEnv,
      gateWaitMs: 0,
      installSignalHandlers: false,
      ports: {
        listBundleApps: async () => [{ pid: 9090, executable: execPath }],
        isPidAlive: () => true,
        gateProbes: {
          appRunning: () => true,
          activeWork: () => ['active-capture'],
          seal: () => undefined,
          lift: () => undefined,
        },
        log: () => undefined,
      },
    });
    expect(closedResult.exitCode).toBe(1);

    // Default openBundle receives --stdout/--stderr when native log FIFO exists, then times out if APP_PID never appears.
    const fifoPath = path.join(root, 'runner-open.pipe');
    const fifoHandle = await openLogFifo(
      fifoPath,
      () => undefined,
      () => undefined,
    );
    let timeoutErr: unknown = null;
    try {
      await mkdir(appDir, { recursive: true });
      await runDesktopDevBundle(stack, {
        binaryPath: binPath,
        env: { ...shimEnv, [stack.nativeLogEnvVar]: fifoPath },
        startTimeoutMs: 120,
        installSignalHandlers: false,
        ports: {
          listBundleApps: async () => [],
          extractEmbeddedPlist: async () => {
            throw new Error('skip stage');
          },
          log: () => undefined,
        },
      });
    } catch (caught) {
      timeoutErr = caught;
    } finally {
      fifoHandle.stop();
    }
    expect(isDesktopDevError(timeoutErr, 'DEV_BUNDLE_START_TIMEOUT')).toBe(true);
    expect(await readFile(callsLog, 'utf8')).toContain(`open -g --stdout ${fifoPath}`);

    // Missing bundle directory after failed staging throws DEV_BUNDLE_MISSING.
    await rm(appDir, { recursive: true, force: true });
    let missingErr: unknown = null;
    try {
      await runDesktopDevBundle(stack, {
        binaryPath: binPath,
        env: shimEnv,
        installSignalHandlers: false,
        ports: {
          listBundleApps: async () => [],
          extractEmbeddedPlist: async () => {
            throw new Error('skip stage');
          },
          log: () => undefined,
        },
      });
    } catch (caught) {
      missingErr = caught;
    }
    expect(isDesktopDevError(missingErr, 'DEV_BUNDLE_MISSING')).toBe(true);
  });

  test('stageBundleBuild forwards per-extraBinary entitlementsPath and hardenedRuntime on non-ad-hoc signing and omits them when absent or ad-hoc', async () => {
    const root = await tempRoot('desktop-dev-extra-signing-');
    const binPath = path.join(root, 'studio-bin');
    const helperBoth = path.join(root, 'helper-both');
    const helperPlain = path.join(root, 'helper-plain');
    const helperEntitledOnly = path.join(root, 'helper-entitled-only');
    const helperRuntimeOnly = path.join(root, 'helper-runtime-only');
    const appEntitlements = path.join(root, 'app-entitlements.plist');
    const helperEntitlements = path.join(root, 'helper-entitlements.plist');
    const onlyEntitlements = path.join(root, 'only-entitlements.plist');
    await Promise.all([
      writeFile(binPath, 'main-binary'),
      writeFile(helperBoth, 'helper-both-bytes'),
      writeFile(helperPlain, 'helper-plain-bytes'),
      writeFile(helperEntitledOnly, 'helper-entitled-bytes'),
      writeFile(helperRuntimeOnly, 'helper-runtime-bytes'),
      writeFile(appEntitlements, '<plist/>'),
      writeFile(helperEntitlements, '<plist/>'),
      writeFile(onlyEntitlements, '<plist/>'),
    ]);

    const identity = 'Developer ID Application: Example Corp (TEAM123456)';
    const extraBinaries = [
      {
        sourcePath: helperBoth,
        bundleName: 'helper-both',
        entitlementsPath: helperEntitlements,
        hardenedRuntime: true,
      },
      {
        sourcePath: helperPlain,
        bundleName: 'helper-plain',
      },
      {
        sourcePath: helperEntitledOnly,
        bundleName: 'helper-entitled-only',
        entitlementsPath: onlyEntitlements,
        hardenedRuntime: false,
      },
      {
        sourcePath: helperRuntimeOnly,
        bundleName: 'helper-runtime-only',
        hardenedRuntime: true,
      },
    ];
    const signedStack = makeStack(root, {
      signingIdentity: identity,
      entitlementsPath: appEntitlements,
      extraBinaries,
    });

    const stagedPath = path.join(root, 'Signed.app.staged');
    const recorded: Array<{
      readonly bundlePath: string;
      readonly identity: string;
      readonly entitlementsPath?: string;
      readonly hardenedRuntime?: boolean;
    }> = [];
    await stageBundleBuild(signedStack, binPath, stagedPath, {
      extractEmbeddedPlist: async (_bin, plist) => {
        await writeFile(plist, '<plist/>');
      },
      convertPlistToXml: async () => undefined,
      setPlistString: async () => undefined,
      setPlistBool: async () => undefined,
      mergePlistUrlTypes: async () => undefined,
      codesignBundle: async (call) => {
        recorded.push(call);
      },
    });

    const macosDir = path.join(stagedPath, 'Contents', 'MacOS');
    expect(recorded).toEqual([
      {
        bundlePath: path.join(macosDir, 'helper-both'),
        identity,
        entitlementsPath: helperEntitlements,
        hardenedRuntime: true,
      },
      {
        bundlePath: path.join(macosDir, 'helper-plain'),
        identity,
      },
      {
        bundlePath: path.join(macosDir, 'helper-entitled-only'),
        identity,
        entitlementsPath: onlyEntitlements,
        hardenedRuntime: false,
      },
      {
        bundlePath: path.join(macosDir, 'helper-runtime-only'),
        identity,
        hardenedRuntime: true,
      },
      {
        bundlePath: stagedPath,
        identity,
        entitlementsPath: appEntitlements,
      },
    ]);

    // Exercise defaultBundleStageToolPorts with fake codesign shim to verify exact CLI flags.
    const binDir = path.join(root, 'fake-bin');
    const codesignLog = path.join(root, 'codesign-argv.jsonl');
    await mkdir(binDir, { recursive: true });
    const segeditShim = path.join(binDir, 'segedit');
    await writeFile(segeditShim, '#!/bin/bash\nprintf "<plist/>" > "$5"\n');
    await chmod(segeditShim, 0o755);
    const plutilShim = path.join(binDir, 'plutil');
    await writeFile(plutilShim, '#!/bin/bash\nexit 0\n');
    await chmod(plutilShim, 0o755);
    const codesignShim = path.join(binDir, 'codesign');
    await writeFile(
      codesignShim,
      `#!/usr/bin/env bun\nimport { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(codesignLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');\n`,
    );
    await chmod(codesignShim, 0o755);

    const shimEnv = { ...Bun.env, PATH: `${binDir}:${Bun.env.PATH ?? ''}` };
    const shimStaged = path.join(root, 'ShimSigned.app.staged');
    const shimMacosDir = path.join(shimStaged, 'Contents', 'MacOS');
    await stageBundleBuild(
      signedStack,
      binPath,
      shimStaged,
      defaultBundleStageToolPorts(shimEnv),
    );
    const invocations = (await readFile(codesignLog, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(invocations).toEqual([
      [
        '--force',
        '--sign',
        identity,
        '--timestamp=none',
        '--options',
        'runtime',
        '--entitlements',
        helperEntitlements,
        path.join(shimMacosDir, 'helper-both'),
      ],
      [
        '--force',
        '--sign',
        identity,
        '--timestamp=none',
        path.join(shimMacosDir, 'helper-plain'),
      ],
      [
        '--force',
        '--sign',
        identity,
        '--timestamp=none',
        '--entitlements',
        onlyEntitlements,
        path.join(shimMacosDir, 'helper-entitled-only'),
      ],
      [
        '--force',
        '--sign',
        identity,
        '--timestamp=none',
        '--options',
        'runtime',
        path.join(shimMacosDir, 'helper-runtime-only'),
      ],
      [
        '--force',
        '--sign',
        identity,
        '--timestamp=none',
        '--entitlements',
        appEntitlements,
        shimStaged,
      ],
    ]);

    // Negative control: ad-hoc signing ('-') does not separately re-sign extraBinaries.
    const adhocStack = makeStack(root, {
      signingIdentity: '-',
      entitlementsPath: appEntitlements,
      extraBinaries,
    });
    const adhocCalls: string[] = [];
    const adhocStaged = path.join(root, 'Adhoc.app.staged');
    await stageBundleBuild(adhocStack, binPath, adhocStaged, {
      extractEmbeddedPlist: async (_bin, plist) => {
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

  test('runDesktopDevBundle reads nativeLogEnvVar from Bun.env when options.env is omitted and strips BUN_INSPECT* from detached watcher', async () => {
    const root = await tempRoot('desktop-dev-bundle-env-');
    const debugDir = path.join(root, 'debug');
    const appDir = path.join(debugDir, 'Studio Dev.app');
    const macosDir = path.join(appDir, 'Contents', 'MacOS');
    await mkdir(macosDir, { recursive: true });
    const binPath = path.join(debugDir, 'studio-bin');
    await writeFile(binPath, 'binary-v1');

    // 1. Subprocess runs runDesktopDevBundle WITHOUT options.env while child env defines nativeLogEnvVar.
    const binDir = path.join(root, 'fake-bin');
    const callsLog = path.join(root, 'open-calls.log');
    await mkdir(binDir, { recursive: true });
    const openShim = path.join(binDir, 'open');
    await writeFile(
      openShim,
      `#!/bin/bash\necho "open $*" >> ${JSON.stringify(callsLog)}\n`,
    );
    await chmod(openShim, 0o755);

    const fifoPath = path.join(root, 'ambient-native.pipe');
    const fifoHandle = await openLogFifo(
      fifoPath,
      () => undefined,
      () => undefined,
    );
    const desktopDevIndex = path.resolve(import.meta.dir, '../src/desktop-dev/index.ts');
    const probeScript = path.join(root, 'probe-ambient-fifo.ts');
    await writeFile(
      probeScript,
      [
        `import { defineDesktopDevStack, isDesktopDevError, runDesktopDevBundle } from ${JSON.stringify(desktopDevIndex)};`,
        'const stack = defineDesktopDevStack({',
        `  repositoryRoot: ${JSON.stringify(root)},`,
        `  logDirectory: ${JSON.stringify(path.join(root, 'logs'))},`,
        `  appDataDirectory: ${JSON.stringify(path.join(root, 'data'))},`,
        `  viteCommand: ['bun', 'vite'],`,
        `  appCommand: ['bun', 'dev'],`,
        `  bundleId: 'com.example.ambient.dev',`,
        `  binaryName: 'studio-bin',`,
        `  productName: 'Studio Dev',`,
        '  ownerCommandMatcher: /owner/,',
        `  restartGate: { sealDirectory: ${JSON.stringify(path.join(root, 'seals'))} },`,
        `  manager: { kind: 'launchd', label: 'com.example.ambient.dev', plistPath: ${JSON.stringify(path.join(root, 'com.example.ambient.dev.plist'))} },`,
        '});',
        'try {',
        '  await runDesktopDevBundle(stack, {',
        `    binaryPath: ${JSON.stringify(binPath)},`,
        '    startTimeoutMs: 120,',
        '    installSignalHandlers: false,',
        '    ports: {',
        '      listBundleApps: async () => [],',
        `      extractEmbeddedPlist: async () => { throw new Error('skip stage'); },`,
        '      log: () => undefined,',
        '    },',
        '  });',
        '  process.exit(2);',
        '} catch (error) {',
        `  process.exit(isDesktopDevError(error, 'DEV_BUNDLE_START_TIMEOUT') ? 0 : 3);`,
        '}',
      ].join('\n'),
    );
    try {
      const stack = makeStack(root);
      const outcome = await runProcess([process.execPath, probeScript], root, {
        environmentWith: {
          PATH: `${binDir}:${Bun.env.PATH ?? ''}`,
          [stack.nativeLogEnvVar]: fifoPath,
        },
      });
      expect(outcome.exitCode).toBe(0);
      const openCalls = await readFile(callsLog, 'utf8');
      expect(openCalls).toContain(`open -g --stdout ${fifoPath} --stderr ${fifoPath}`);
    } finally {
      fifoHandle.stop();
    }

    // 2. Detached parent-exit watcher receives options.env with BUN_INSPECT* stripped.
    const fakeApp = spawnUnderTest(['sleep', '60']);
    const preloadHit = path.join(root, 'preload-hit.txt');
    const preloadScript = path.join(root, 'bad-preload.js');
    await writeFile(
      preloadScript,
      `require('node:fs').writeFileSync(${JSON.stringify(preloadHit)}, 'hit');\n`,
    );
    const stack = makeStack(root);
    const executablePath = path.join(macosDir, 'Studio Dev');
    const abort = new AbortController();
    let opened = false;
    let runningApp: number | null = fakeApp.pid;
    const runnerPromise = runDesktopDevBundle(stack, {
      binaryPath: binPath,
      runnerPid: process.pid,
      startTimeoutMs: 5_000,
      installSignalHandlers: false,
      signal: abort.signal,
      env: {
        ...Bun.env,
        DEVKIT_WATCHER_PROBE: 'watcher-present',
        BUN_INSPECT: '1',
        BUN_INSPECT_CONNECT_TO: 'ws://127.0.0.1:9999',
        BUN_INSPECT_NOTIFY: '1',
        BUN_INSPECT_PRELOAD: preloadScript,
      },
      ports: {
        listBundleApps: async () =>
          opened && runningApp !== null
            ? [{ pid: runningApp, executable: executablePath }]
            : [],
        extractEmbeddedPlist: async () => {
          throw new Error('reuse existing bundle');
        },
        openBundle: async () => {
          opened = true;
        },
        signalPid: () => {
          runningApp = null;
        },
        isPidAlive: (pid) => runningApp === pid,
        isPidGone: async (pid) => runningApp !== pid,
        log: () => undefined,
      },
    });
    try {
      let watcherPid: number | null = null;
      await until(async () => {
        const rows = await listProcessTable();
        const found = rows.find(
          (row) =>
            row.command.includes('process.kill(app, "SIGTERM")') &&
            row.command.includes(` ${process.pid} ${fakeApp.pid}`),
        );
        watcherPid = found?.pid ?? null;
        return watcherPid !== null;
      }, 5_000);
      expect(watcherPid).not.toBeNull();
      const envText =
        process.platform === 'linux'
          ? await readFile(`/proc/${watcherPid}/environ`, 'utf8')
          : (
              await runProcess(
                ['ps', 'eww', '-p', String(watcherPid), '-o', 'command='],
                root,
              )
            ).stdout;
      expect(envText).toContain('DEVKIT_WATCHER_PROBE=watcher-present');
      expect(envText).not.toContain('BUN_INSPECT=');
      expect(envText).not.toContain('BUN_INSPECT_CONNECT_TO=');
      expect(envText).not.toContain('BUN_INSPECT_NOTIFY=');
      expect(envText).not.toContain('BUN_INSPECT_PRELOAD=');
      expect(await Bun.file(preloadHit).exists()).toBe(false);
    } finally {
      abort.abort();
      await runnerPromise;
      await stopProcessGroup(fakeApp);
    }
  });
});
