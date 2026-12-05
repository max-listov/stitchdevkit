import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { errnoCodeOf } from '../../../src/os-errno.ts';
import type { DesktopRelease } from './desktop-release-declaration.ts';
import {
  type DesktopReleaseHost,
  type DesktopStep,
  type DesktopStepRunner,
  defaultDesktopReleaseHost,
  requireStep,
} from './desktop-release-steps.ts';

/**
 * The sandbox profile a desktop application starts under before it is published: every outbound
 * connection is denied except to this machine, and children inherit it. Loopback stays open
 * because an application reaches its own runtime and sidecars there; a host outside does not
 * answer, which is what a user without a network sees.
 */
export const OFFLINE_SANDBOX_PROFILE =
  '(version 1)(allow default)(deny network-outbound (remote ip "*:*"))(allow network-outbound (remote ip "localhost:*"))';

/** TEST-NET-1 (RFC 5737): routed nowhere, so only the sandbox can refuse it at once. */
export const OFFLINE_PROBE_ADDRESS = '192.0.2.1';
const PROBE_TIMEOUT_MS = 30_000;
const CURL_MAX_TIME_SECONDS = '5';
const DEFAULT_SMOKE_TIMEOUT_MS = 5 * 60_000;
const LOOPBACK_MARKER = 'devkit-offline-loopback';

/** Wraps a command in macOS `sandbox-exec` under {@link OFFLINE_SANDBOX_PROFILE}. */
export function offlineSandboxArgv(
  argv: readonly [string, ...string[]],
): [string, ...string[]] {
  const executable = argv[0];
  if (
    argv.length === 0 ||
    typeof executable !== 'string' ||
    executable.trim() === '' ||
    executable.includes('\0')
  )
    throw new Error(
      'desktop-release-offline-argv-empty: offlineSandboxArgv requires a non-empty executable in argv[0]',
    );
  return ['sandbox-exec', '-p', OFFLINE_SANDBOX_PROFILE, ...argv];
}

function curlStep(
  name: string,
  url: string,
  options: { verbose?: boolean } = {},
): DesktopStep {
  return {
    name,
    argv: offlineSandboxArgv(
      options.verbose
        ? [
            'curl',
            '--no-progress-meter',
            '--show-error',
            '--verbose',
            '--max-time',
            CURL_MAX_TIME_SECONDS,
            url,
          ]
        : ['curl', '--silent', '--show-error', '--max-time', CURL_MAX_TIME_SECONDS, url],
    ),
    timeoutMs: PROBE_TIMEOUT_MS,
  };
}

/**
 * Proves on this machine, before anything starts under it, that the profile denies the network
 * and leaves loopback open. A Mac whose network happens to be down would pass an "offline start"
 * that proves nothing, so the outside probe passes `--verbose` (macOS `curl` only prints
 * `* Immediate connect fail ...: Operation not permitted` in verbose output and otherwise reports
 * `Couldn't connect to server`) and must be refused by the sandbox itself (`Operation not
 * permitted`), not time out; and a profile that refused loopback as well would fail every
 * application for a reason that is not the application's.
 */
export async function assertOfflineProfileHolds(
  host?: Partial<DesktopReleaseHost>,
): Promise<void> {
  const defaults = defaultDesktopReleaseHost();
  const platform = host?.platform ?? defaults.platform;
  if (platform !== 'darwin')
    throw new Error(
      `desktop-release-requires-macos: sandbox-exec exists only on macOS; this is ${platform}`,
    );
  const run = host?.run ?? defaults.run;
  const outside = await run(
    curlStep('offline profile denies the network', `http://${OFFLINE_PROBE_ADDRESS}/`, {
      verbose: true,
    }),
  );
  if (
    outside.exitCode === 0 ||
    !`${outside.stdout}${outside.stderr}`.includes('Operation not permitted')
  )
    throw new Error(
      `desktop-release-offline-profile-ineffective: under the offline profile ${OFFLINE_PROBE_ADDRESS} must be refused by the sandbox (Operation not permitted); it exited ${outside.exitCode}: ${`${outside.stdout}${outside.stderr}`.trim() || 'no output'}`,
    );
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => new Response(LOOPBACK_MARKER),
  });
  try {
    const loopback = await run(
      curlStep('offline profile keeps loopback', `http://127.0.0.1:${server.port}/`),
    );
    if (loopback.exitCode !== 0 || loopback.stdout.trim() !== LOOPBACK_MARKER)
      throw new Error(
        `desktop-release-offline-profile-blocks-loopback: under the offline profile 127.0.0.1 must answer; it exited ${loopback.exitCode}: ${`${loopback.stdout}${loopback.stderr}`.trim() || 'no output'}`,
      );
  } finally {
    await server.stop(true);
  }
}

export function validateScratchDirectory(scratch: string): string {
  if (!scratch.trim() || scratch.includes('\0'))
    throw new Error(
      'desktop-release-scratch-invalid: scratch must be a non-empty directory path',
    );
  return path.resolve(scratch);
}

export function validateExecutableName(executable: string): string {
  if (
    !executable.trim() ||
    executable.includes('\0') ||
    !/^[^/]+$/.test(executable) ||
    executable === '.' ||
    executable === '..'
  )
    throw new Error(
      `desktop-release-executable-invalid: executable "${executable}" must name a single file inside Contents/MacOS`,
    );
  return executable;
}

/**
 * Starts the unpacked application through the project's smoke under the offline profile, with an
 * empty home, and returns how long it took. The smoke decides what "started" means for its
 * application (a health answer, a ready line, no orphans after a kill); a non-zero exit is a
 * refusal that names it, and no receipt is written after one.
 */
export async function runOfflineSmoke(input: {
  release: DesktopRelease;
  appPath: string;
  scratch: string;
  run: DesktopStepRunner;
  cwd?: string;
  executable?: string;
}): Promise<{ durationMs: number }> {
  const scratchRoot = validateScratchDirectory(input.scratch);
  const executable =
    input.executable === undefined
      ? input.release.declaration.executable
      : validateExecutableName(input.executable);
  await mkdir(scratchRoot, { recursive: true });
  const home = path.join(scratchRoot, 'smoke-home');
  try {
    await mkdir(home, { mode: 0o700 });
  } catch (error) {
    if (errnoCodeOf(error) === 'EEXIST')
      throw new Error(
        `desktop-release-smoke-home-occupied: ${home} already exists; offline smoke requires an empty home`,
        { cause: error },
      );
    throw error;
  }
  const command = input.release.smoke({
    appPath: input.appPath,
    executablePath: path.join(input.appPath, 'Contents/MacOS', executable),
    home,
  });
  const cwd = command.cwd ?? input.cwd;
  const started = performance.now();
  await requireStep(input.run, {
    name: 'offline smoke',
    argv: offlineSandboxArgv(command.argv),
    ...(cwd === undefined ? {} : { cwd }),
    environment: { ...command.environment, HOME: home, CFFIXED_USER_HOME: home },
    output: 'tail',
    timeoutMs: command.timeoutMs ?? DEFAULT_SMOKE_TIMEOUT_MS,
  });
  return { durationMs: Math.round(performance.now() - started) };
}
