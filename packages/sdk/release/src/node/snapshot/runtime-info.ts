import { readlink, realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  runStageCommand,
  STAGE_QUERY_TIMEOUT_MS,
  type StageCapture,
} from '../../engine/command.ts';
import {
  BoundedStatFingerprintCache,
  regularFileFingerprint,
} from '../../host-apps/stat-fingerprint-cache.ts';
import { launchedFile } from '../../supervisor/named-launcher-files.ts';

interface ResolvedAppRuntime {
  readonly interpreter: string | null;
  readonly version: string | null;
}

const binaryVersionCache = new BoundedStatFingerprintCache<string | null>(128);

const KNOWN_INTERPRETERS: ReadonlyMap<string, { name: string; args: readonly string[] }> =
  new Map([
    ['bun', { name: 'bun', args: ['--version'] }],
    ['node', { name: 'node', args: ['--version'] }],
    ['deno', { name: 'deno', args: ['--version'] }],
    ['python', { name: 'python', args: ['--version'] }],
    ['python3', { name: 'python', args: ['--version'] }],
    ['ruby', { name: 'ruby', args: ['--version'] }],
    ['go', { name: 'go', args: ['version'] }],
  ]);

function detectInterpreterName(executablePath: string): {
  name: string;
  args: readonly string[];
} | null {
  const base = path.basename(executablePath).toLowerCase();
  const direct = KNOWN_INTERPRETERS.get(base);
  if (direct !== undefined) return direct;
  if (/^python3\.\d+$/.test(base)) return { name: 'python', args: ['--version'] };
  return null;
}

function normalizeVersionOutput(stdout: string): string | null {
  const firstLine = stdout.split(/\r?\n/)[0]?.trim() ?? '';
  if (firstLine.length === 0) return null;
  const semverMatch = /v?(\d+\.\d+\.\d+(?:[.-][0-9A-Za-z]+)*)/.exec(firstLine);
  if (semverMatch?.[1]) return semverMatch[1];
  return firstLine.slice(0, 120);
}

/**
 * The file an executable path runs, by the identity of that file, or `null` when it cannot be said.
 *
 * `ExecStart` names an interpreter by its link more often than not (`/usr/local/bin/bun`), and the
 * link itself is not a file to fingerprint: kept by the link, every read of a stopped app ran the
 * interpreter again to ask its version — nineteen processes per node snapshot on a node of dev stands.
 * The link's target is in the key, so a link moved to another binary is asked again.
 */
async function executableFingerprint(executablePath: string): Promise<string | null> {
  let target: string;
  try {
    target = await realpath(executablePath);
  } catch {
    // tolerates: an unresolvable path is not cached, and the probe below says what it runs.
    return null;
  }
  const fingerprint = await regularFileFingerprint(target);
  return fingerprint === null ? null : `${target}\0${fingerprint}`;
}

async function probeExecutableVersion(
  executablePath: string,
  args: readonly string[],
  capture: StageCapture,
): Promise<string | null> {
  const fingerprint = await executableFingerprint(executablePath);
  const cacheKey = `${executablePath}\0${args.join(' ')}`;
  const cached = binaryVersionCache.get(cacheKey, fingerprint);
  if (cached.hit) return cached.value;
  try {
    const result = await capture({
      command: executablePath,
      args: [...args],
      cwd: '/',
      pathPolicy: 'bounded-system',
      descendants: 'terminate-after-leader',
      timeoutMs: Math.min(STAGE_QUERY_TIMEOUT_MS, 2_000),
      output: { capture: { maxBytes: 4_096 }, exit: 'judge' },
    });
    const text = result.stdout.trim() || result.stderr.trim();
    const version = result.exitCode === 0 ? normalizeVersionOutput(text) : null;
    if (fingerprint !== null) {
      binaryVersionCache.set(cacheKey, fingerprint, version);
    }
    return version;
  } catch {
    // tolerates: unreachable or non-executable binary path leaves runtime version null without failing snapshot.
    return null;
  }
}

async function resolveExecutableFromPid(pid: number | null): Promise<string | null> {
  if (pid === null || pid <= 0 || process.platform !== 'linux') return null;
  try {
    const target = await readlink(`/proc/${pid}/exe`);
    return target.startsWith('/') ? target.replace(/ \(deleted\)$/, '') : null;
  } catch {
    // tolerates: exited process or restricted /proc/<pid>/exe simply falls back to ExecStart or null.
    return null;
  }
}

/**
 * Resolves the runtime interpreter and version of a running/configured app from its live process
 * executable (`/proc/<pid>/exe`) or systemd `ExecStart` path, caching `--version` probes by file
 * stat fingerprint. Returns `{ interpreter: null, version: null }` when unobservable.
 */
export async function resolveAppRuntimeInfo(input: {
  pid: number | null;
  execStartPath?: string | null;
  capture?: StageCapture;
}): Promise<ResolvedAppRuntime> {
  const capture = input.capture ?? runStageCommand;
  const pidExe = await resolveExecutableFromPid(input.pid);
  const declared = input.execStartPath ? await launchedFile(input.execStartPath) : null;
  const candidates = [pidExe, declared].filter(
    (value): value is string => value?.startsWith('/') === true,
  );
  for (const executable of candidates) {
    const detected = detectInterpreterName(executable);
    if (detected === null) continue;
    const version = await probeExecutableVersion(executable, detected.args, capture);
    return { interpreter: detected.name, version };
  }
  const primary = candidates[0] ?? null;
  if (primary !== null) {
    const base = path.basename(primary);
    return { interpreter: base.length > 0 ? base.slice(0, 64) : null, version: null };
  }
  return { interpreter: null, version: null };
}
