import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { commandText, runFiniteCommand } from '../../../src/command.ts';
import { applicationBundleOf } from '../contract/macos-application.ts';
import { parsePlistDict } from '../desktop/plist.ts';
import {
  LaunchdPlistRefusal,
  type ManagedLaunchdLauncher,
} from './launchd-managed-plist.ts';

async function readSigningTool(argv: [string, ...string[]]): Promise<string> {
  const result = await runFiniteCommand({
    argv,
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 16_384 } },
    timeoutMs: 15_000,
  });
  if (result.exitCode !== 0) {
    throw new LaunchdPlistRefusal(
      'launchd-plist-invalid',
      `Cannot verify application owner with ${argv[0]}: ${commandText(result, 'stderr', { trim: true, invalid: 'replace' }) || result.exitCode || 'interrupted'}`,
    );
  }
  return commandText(result, 'stdout', { trim: true });
}

/**
 * An application can own a job only when the command is the signed bundle's own
 * main executable. Never accept a caller-supplied bundle identifier or prepend a
 * product executable to an unrelated command.
 */
export async function launchdCommandOwner(
  executable: string,
  fallback: ManagedLaunchdLauncher,
  run = readSigningTool,
): Promise<ManagedLaunchdLauncher> {
  if (executable === fallback.executable || executable === fallback.previousExecutable)
    return fallback;
  const bundle = applicationBundleOf(executable);
  if (bundle === null) return fallback;
  const contents = path.join(bundle, 'Contents');
  const field = (key: string) =>
    run([
      '/usr/bin/plutil',
      '-extract',
      key,
      'raw',
      '-o',
      '-',
      path.join(contents, 'Info.plist'),
    ]);
  const main = await field('CFBundleExecutable');
  const bundleIdentifier = await field('CFBundleIdentifier');
  if (
    main !== path.basename(executable) ||
    !/^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/u.test(bundleIdentifier) ||
    bundleIdentifier === fallback.bundleIdentifier ||
    (await realpath(executable)) !==
      path.join(await realpath(bundle), 'Contents', 'MacOS', main)
  ) {
    throw new LaunchdPlistRefusal(
      'launchd-plist-invalid',
      `Cannot bind ${executable} to its application. Expected the bundle's own main executable and a distinct identifier.`,
    );
  }
  // An Apple-issued signature is required, including for development builds.
  await run([
    '/usr/bin/codesign',
    '--verify',
    '--strict',
    `-R=anchor apple generic and identifier "${bundleIdentifier}"`,
    bundle,
  ]);
  return { executable, bundleIdentifier, ownsCommand: true };
}

/** Recheck the existing job under its own owner before a declaration changes the command. */
export async function existingLaunchdOwner(
  xml: string,
  fallback: ManagedLaunchdLauncher,
): Promise<ManagedLaunchdLauncher> {
  const args = parsePlistDict(xml).get('ProgramArguments');
  const first = args?.kind === 'array' ? args.items[0] : undefined;
  return first?.kind === 'string' ? launchdCommandOwner(first.value, fallback) : fallback;
}
