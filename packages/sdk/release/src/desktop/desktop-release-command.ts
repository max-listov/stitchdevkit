import path from 'node:path';
import { ReleaseUsageError } from '../runner/release-usage-error.ts';
import {
  prepareDesktopUpdate,
  publishPreparedDesktopUpdate,
  smokeDesktopApplication,
  verifyDesktopApplication,
} from './desktop-release.ts';
import type { DesktopRelease } from './desktop-release-declaration.ts';
import type { DesktopReleaseHost } from './desktop-release-steps.ts';

export const DESKTOP_RELEASE_USAGE = [
  'Usage: bun scripts/release/runner.ts desktop <command> [options]',
  '',
  '  prepare --channel <name> --version <x.y.z> --notes <text> --output <directory> [--signed-only]',
  '            build, sign every declared binary, notarize, verify, pack and sign the update;',
  '            writes the package and prepared-update.json, publishes nothing',
  '  verify --app <path.app> [--signed-only]',
  '            the signatures, entitlements, stapled ticket and Gatekeeper verdict of a bundle',
  '  smoke --app <path.app>',
  '            prove the offline sandbox profile and run the declared smoke over a bundle',
  '  publish --receipt <prepared-update.json>',
  '            re-hash the prepared package and hand it to the declared publisher',
].join('\n');

interface ParsedOptions {
  values: Map<string, string>;
  flags: Set<string>;
}

function parseOptions(
  args: readonly string[],
  spec: { readonly valued: readonly string[]; readonly boolean: readonly string[] },
): ParsedOptions {
  const valued = new Set(spec.valued);
  const boolean = new Set(spec.boolean);
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === undefined) break;
    if (valued.has(token)) {
      if (values.has(token))
        throw new ReleaseUsageError(`duplicate option: ${token}`, DESKTOP_RELEASE_USAGE);
      const value = args[index + 1];
      if (value === undefined)
        throw new ReleaseUsageError(`${token} needs a value`, DESKTOP_RELEASE_USAGE);
      /* A value may begin with a dash (`--notes "-- fix"`); it may not be another option of this command. */
      if (valued.has(value) || boolean.has(value))
        throw new ReleaseUsageError(
          `${token} needs a value, and is followed by the option ${value}`,
          DESKTOP_RELEASE_USAGE,
        );
      values.set(token, value);
      index += 1;
      continue;
    }
    if (boolean.has(token)) {
      if (flags.has(token))
        throw new ReleaseUsageError(`duplicate option: ${token}`, DESKTOP_RELEASE_USAGE);
      flags.add(token);
      continue;
    }
    if (token.startsWith('-'))
      throw new ReleaseUsageError(
        `unknown desktop option: ${token}`,
        DESKTOP_RELEASE_USAGE,
      );
    throw new ReleaseUsageError(`unexpected argument: ${token}`, DESKTOP_RELEASE_USAGE);
  }
  return { values, flags };
}

function required(parsed: ParsedOptions, flag: string): string {
  const value = parsed.values.get(flag);
  if (value === undefined)
    throw new ReleaseUsageError(`desktop needs ${flag}`, DESKTOP_RELEASE_USAGE);
  return value;
}

/** `desktop prepare | verify | smoke | publish`, from the project's one runner. */
export async function runDesktopReleaseCommand(input: {
  release: DesktopRelease;
  projectRoot: string;
  args: readonly string[];
  host?: DesktopReleaseHost;
  write?: (line: string) => void;
}): Promise<void> {
  const [command = '', ...rest] = input.args;
  const write = input.write ?? console.log;
  const resolve = (value: string) => path.resolve(input.projectRoot, value);
  if (command === 'prepare') {
    const parsed = parseOptions(rest, {
      valued: ['--channel', '--version', '--notes', '--output'],
      boolean: ['--signed-only'],
    });
    await prepareDesktopUpdate({
      release: input.release,
      projectRoot: input.projectRoot,
      channel: required(parsed, '--channel'),
      version: required(parsed, '--version'),
      notes: required(parsed, '--notes'),
      outputDirectory: resolve(required(parsed, '--output')),
      signedOnly: parsed.flags.has('--signed-only'),
      ...(input.host ? { host: input.host } : {}),
      write,
    });
    return;
  }
  if (command === 'verify') {
    const parsed = parseOptions(rest, {
      valued: ['--app'],
      boolean: ['--signed-only'],
    });
    const notarized = !parsed.flags.has('--signed-only');
    const appPath = resolve(required(parsed, '--app'));
    await verifyDesktopApplication({
      release: input.release,
      appPath,
      notarized,
      ...(input.host ? { host: input.host } : {}),
    });
    write(`✓ desktop: ${appPath} verifies${notarized ? ' as notarized' : ' as signed'}`);
    return;
  }
  if (command === 'smoke') {
    const parsed = parseOptions(rest, {
      valued: ['--app'],
      boolean: [],
    });
    const rawApp = required(parsed, '--app');
    if (!rawApp.trim())
      throw new ReleaseUsageError('--app needs a non-empty path', DESKTOP_RELEASE_USAGE);
    const appPath = resolve(rawApp);
    const result = await smokeDesktopApplication({
      release: input.release,
      appPath,
      cwd: input.projectRoot,
      ...(input.host ? { host: input.host } : {}),
    });
    write(`✓ desktop: ${appPath} started offline in ${result.durationMs} ms`);
    return;
  }
  if (command === 'publish') {
    const parsed = parseOptions(rest, {
      valued: ['--receipt'],
      boolean: [],
    });
    const receipt = await publishPreparedDesktopUpdate({
      release: input.release,
      receiptPath: resolve(required(parsed, '--receipt')),
    });
    write(
      `✓ desktop: ${receipt.applicationId} ${receipt.version} handed to the ${receipt.channel} publisher`,
    );
    return;
  }
  throw new ReleaseUsageError(
    command ? `unknown desktop command: ${command}` : 'name a desktop command',
    DESKTOP_RELEASE_USAGE,
  );
}
