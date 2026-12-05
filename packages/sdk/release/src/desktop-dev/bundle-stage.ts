import { constants as fsConstants } from 'node:fs';
import { copyFile, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  ambientEnvironmentWithoutInspector,
  commandText,
  runFiniteCommand,
} from '../../../src/command.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { lstatOrNull } from '../../../src/fs-presence.ts';
import { errnoCodeOf } from '../../../src/os-errno.ts';
import type { DesktopDevStack } from './contract.ts';

const TOOL_TIMEOUT_MS = 60_000;
const TOOL_MAX_BYTES = 1024 * 1024;
const FICLONE_FALLBACK_CODES: ReadonlySet<string> = new Set([
  'ENOTSUP',
  'EOPNOTSUPP',
  'EXDEV',
  'EINVAL',
  'ENOSYS',
]);

export interface BundleStageToolPorts {
  readonly extractEmbeddedPlist: (binaryPath: string, plistPath: string) => Promise<void>;
  readonly convertPlistToXml: (plistPath: string) => Promise<void>;
  readonly setPlistString: (
    plistPath: string,
    key: string,
    value: string,
  ) => Promise<void>;
  readonly setPlistBool: (
    plistPath: string,
    key: string,
    value: boolean,
  ) => Promise<void>;
  readonly mergePlistUrlTypes: (
    sourcePlist: string,
    targetPlist: string,
  ) => Promise<void>;
  readonly codesignBundle: (options: {
    readonly bundlePath: string;
    readonly identity: string;
    readonly entitlementsPath?: string;
    readonly hardenedRuntime?: boolean;
  }) => Promise<void>;
}

/** Copy a binary with APFS `COPYFILE_FICLONE` when supported, falling back to an ordinary copy. */
export async function copyFileWithCloneFallback(
  source: string,
  destination: string,
): Promise<void> {
  try {
    await copyFile(source, destination, fsConstants.COPYFILE_FICLONE);
  } catch (error) {
    const code = errnoCodeOf(error);
    if (code !== undefined && FICLONE_FALLBACK_CODES.has(code)) {
      await copyFile(source, destination);
      return;
    }
    throw error;
  }
}

async function runStageTool(
  argv: readonly [string, ...string[]],
  env: Readonly<Record<string, string | undefined>> | undefined,
  label: string,
): Promise<string> {
  const outcome = await runFiniteCommand({
    argv,
    environment: ambientEnvironmentWithoutInspector({}, env),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: TOOL_MAX_BYTES } },
    timeoutMs: TOOL_TIMEOUT_MS,
  });
  if (outcome.exitCode !== 0) {
    const stderr = commandText(outcome, 'stderr', { trim: true, invalid: 'replace' });
    throw new Error(
      `${label} failed (exit ${outcome.exitCode ?? outcome.signal}): ${stderr}`,
    );
  }
  return commandText(outcome, 'stdout', { trim: true, invalid: 'replace' });
}

/** Build macOS staging tool adapters backed by bounded `runFiniteCommand` calls. */
export function defaultBundleStageToolPorts(
  env: Readonly<Record<string, string | undefined>> | undefined,
  overrides: Partial<BundleStageToolPorts> = {},
): BundleStageToolPorts {
  return {
    extractEmbeddedPlist:
      overrides.extractEmbeddedPlist ??
      (async (binaryPath, plistPath) => {
        await runStageTool(
          ['segedit', binaryPath, '-extract', '__TEXT', '__info_plist', plistPath],
          env,
          'segedit',
        );
      }),
    convertPlistToXml:
      overrides.convertPlistToXml ??
      (async (plistPath) => {
        await runStageTool(['plutil', '-convert', 'xml1', plistPath], env, 'plutil');
      }),
    setPlistString:
      overrides.setPlistString ??
      (async (plistPath, key, value) => {
        await runStageTool(
          ['plutil', '-replace', key, '-string', value, plistPath],
          env,
          `plutil replace ${key}`,
        );
      }),
    setPlistBool:
      overrides.setPlistBool ??
      (async (plistPath, key, value) => {
        await runStageTool(
          ['plutil', '-replace', key, '-bool', value ? 'YES' : 'NO', plistPath],
          env,
          `plutil replace ${key}`,
        );
      }),
    mergePlistUrlTypes:
      overrides.mergePlistUrlTypes ??
      (async (sourcePlist, targetPlist) => {
        const outcome = await runFiniteCommand({
          argv: [
            'plutil',
            '-extract',
            'CFBundleURLTypes',
            'xml1',
            '-o',
            '-',
            sourcePlist,
          ],
          environment: ambientEnvironmentWithoutInspector({}, env),
          descendants: 'terminate-after-leader',
          output: { capture: { maxBytes: TOOL_MAX_BYTES } },
          timeoutMs: TOOL_TIMEOUT_MS,
        });
        if (outcome.exitCode !== 0) return;
        const xml = commandText(outcome, 'stdout', { trim: true, invalid: 'replace' });
        if (xml.length === 0) return;
        await runStageTool(
          ['plutil', '-replace', 'CFBundleURLTypes', '-xml', xml, targetPlist],
          env,
          'plutil replace CFBundleURLTypes',
        );
      }),
    codesignBundle:
      overrides.codesignBundle ??
      (async ({ bundlePath, identity, entitlementsPath, hardenedRuntime }) => {
        const argv: [string, ...string[]] = [
          'codesign',
          '--force',
          '--sign',
          identity,
          '--timestamp=none',
          ...(hardenedRuntime === true ? ['--options', 'runtime'] : []),
          ...(entitlementsPath === undefined ? [] : ['--entitlements', entitlementsPath]),
          bundlePath,
        ];
        await runStageTool(argv, env, 'codesign');
      }),
  };
}

/**
 * Assemble and codesign a thin macOS `.app` bundle inside `stagedPath` without touching the live
 * bundle. Copies main binary and `extraBinaries` with APFS clone fallback, writes icon and merged
 * `Info.plist`, and signs `stagedPath`.
 */
export async function stageBundleBuild(
  stack: DesktopDevStack,
  binaryPath: string,
  stagedPath: string,
  ports: BundleStageToolPorts,
): Promise<void> {
  const contents = path.join(stagedPath, 'Contents');
  const macosDir = path.join(contents, 'MacOS');
  const resourcesDir = path.join(contents, 'Resources');
  await rm(stagedPath, { recursive: true, force: true });
  await mkdirExactMode(macosDir, { mode: 0o755, recursive: true });
  await mkdirExactMode(resourcesDir, { mode: 0o755, recursive: true });
  await copyFileWithCloneFallback(binaryPath, path.join(macosDir, stack.executableName));

  const copiedExtraBinaries: Array<{
    readonly destPath: string;
    readonly entitlementsPath?: string;
    readonly hardenedRuntime?: boolean;
  }> = [];
  for (const extra of stack.extraBinaries) {
    const present = await lstatOrNull(extra.sourcePath);
    if (present === null) {
      if (extra.optional) continue;
      throw new Error(`Required extra binary missing: ${extra.sourcePath}`);
    }
    const extraDestPath = path.join(macosDir, extra.bundleName);
    await copyFileWithCloneFallback(extra.sourcePath, extraDestPath);
    copiedExtraBinaries.push({
      destPath: extraDestPath,
      ...(extra.entitlementsPath === undefined
        ? {}
        : { entitlementsPath: extra.entitlementsPath }),
      ...(extra.hardenedRuntime === undefined
        ? {}
        : { hardenedRuntime: extra.hardenedRuntime }),
    });
  }

  if (stack.iconPath !== undefined) {
    await copyFile(stack.iconPath, path.join(resourcesDir, 'icon.icns'));
  }

  const plistPath = path.join(contents, 'Info.plist');
  await rm(plistPath, { force: true });
  await ports.extractEmbeddedPlist(binaryPath, plistPath);
  await ports.convertPlistToXml(plistPath);
  const stringEntries: Array<[string, string]> = [
    ['CFBundleDisplayName', stack.productName],
    ['CFBundleName', stack.productName],
    ['CFBundleIdentifier', stack.bundleId],
    ['CFBundleExecutable', stack.executableName],
    ['CFBundlePackageType', 'APPL'],
    ['LSMinimumSystemVersion', stack.minimumSystemVersion],
  ];
  if (stack.iconPath !== undefined) {
    stringEntries.push(['CFBundleIconFile', 'icon.icns']);
  }
  for (const [key, value] of stringEntries) {
    await ports.setPlistString(plistPath, key, value);
  }
  await ports.setPlistBool(plistPath, 'NSHighResolutionCapable', true);

  if (stack.plistMerge !== undefined && (await lstatOrNull(stack.plistMerge)) !== null) {
    await ports.mergePlistUrlTypes(stack.plistMerge, plistPath);
  }

  if (stack.signingIdentity !== '-') {
    for (const extra of copiedExtraBinaries) {
      await ports.codesignBundle({
        bundlePath: extra.destPath,
        identity: stack.signingIdentity,
        ...(extra.entitlementsPath === undefined
          ? {}
          : { entitlementsPath: extra.entitlementsPath }),
        ...(extra.hardenedRuntime === undefined
          ? {}
          : { hardenedRuntime: extra.hardenedRuntime }),
      });
    }
  }

  await ports.codesignBundle({
    bundlePath: stagedPath,
    identity: stack.signingIdentity,
    ...(stack.entitlementsPath === undefined
      ? {}
      : { entitlementsPath: stack.entitlementsPath }),
  });
}
