import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  ambientEnvironmentWithoutInspector,
  commandText,
  runFiniteCommand,
} from '../../../src/command.ts';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';

const PS_TIMEOUT_MS = 10_000;
const PS_MAX_BYTES = 4 * 1024 * 1024;
const PLUTIL_TIMEOUT_MS = 5_000;
const PLUTIL_MAX_BYTES = 64 * 1024;

export interface AppProcess {
  readonly pid: number;
  readonly executable: string;
}

export interface ProcessTableEntry {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
  readonly command: string;
}

/** Extract the enclosing `.app` bundle directory from a macOS bundle executable path. */
export function bundleOfExecutable(executable: string): string | null {
  const marker = executable.lastIndexOf('.app/Contents/MacOS/');
  return marker < 0 ? null : executable.slice(0, marker + '.app'.length);
}

/** Parse `ps -axww -o pid=,ppid=,pgid=,command=` output into typed process table rows. */
export function parseProcessTable(stdout: string): ProcessTableEntry[] {
  const rows: ProcessTableEntry[] = [];
  for (const line of stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/u.exec(line);
    if (!match) continue;
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      pgid: Number(match[3]),
      command: match[4] ?? '',
    });
  }
  return rows;
}

/** Query the host process table via a bounded `ps` call. */
export async function listProcessTable(
  env?: Readonly<Record<string, string | undefined>>,
): Promise<ProcessTableEntry[]> {
  const outcome = await runFiniteCommand({
    argv: ['ps', '-axww', '-o', 'pid=,ppid=,pgid=,command='],
    environment: ambientEnvironmentWithoutInspector({}, env),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: PS_MAX_BYTES } },
    timeoutMs: PS_TIMEOUT_MS,
  });
  if (outcome.exitCode !== 0) {
    const stderr = commandText(outcome, 'stderr', { trim: true, invalid: 'replace' });
    throw new Error(`ps exited ${outcome.exitCode ?? outcome.signal}: ${stderr}`);
  }
  return parseProcessTable(
    commandText(outcome, 'stdout', { trim: false, invalid: 'replace' }),
  );
}

async function listPidAndComm(
  env?: Readonly<Record<string, string | undefined>>,
): Promise<AppProcess[]> {
  const outcome = await runFiniteCommand({
    argv: ['ps', '-axww', '-o', 'pid=,comm='],
    environment: ambientEnvironmentWithoutInspector({}, env),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: PS_MAX_BYTES } },
    timeoutMs: PS_TIMEOUT_MS,
  });
  if (outcome.exitCode !== 0) {
    const stderr = commandText(outcome, 'stderr', { trim: true, invalid: 'replace' });
    throw new Error(`ps exited ${outcome.exitCode ?? outcome.signal}: ${stderr}`);
  }
  const found: AppProcess[] = [];
  for (const line of commandText(outcome, 'stdout', {
    trim: false,
    invalid: 'replace',
  }).split('\n')) {
    const match = /^\s*(\d+)\s+(.+)$/u.exec(line);
    if (match?.[1] && match[2]) {
      found.push({ pid: Number(match[1]), executable: match[2] });
    }
  }
  return found;
}

async function readBundleIdentifier(
  bundlePath: string,
  expectedBundleId: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<string | null> {
  const plistPath = path.join(bundlePath, 'Contents', 'Info.plist');
  const bytes = await orNullWhenAbsent(() => readFile(plistPath));
  if (bytes === null || !bytes.includes(expectedBundleId)) return null;
  const outcome = await runFiniteCommand({
    argv: ['plutil', '-extract', 'CFBundleIdentifier', 'raw', '-o', '-', plistPath],
    environment: ambientEnvironmentWithoutInspector({}, env),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: PLUTIL_MAX_BYTES } },
    timeoutMs: PLUTIL_TIMEOUT_MS,
  });
  if (outcome.exitCode !== 0) return null;
  return commandText(outcome, 'stdout', { trim: true, invalid: 'replace' });
}

export interface ListAppProcessesOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly listComm?: () => Promise<readonly AppProcess[]>;
  readonly readBundleId?: (bundlePath: string) => Promise<string | null>;
}

/**
 * Find every running process executing from any `.app` bundle whose `CFBundleIdentifier` equals
 * `bundleId`. Reads each bundle's `Info.plist` at most once per call.
 */
export async function listAppProcessesByBundleId(
  bundleId: string,
  options: ListAppProcessesOptions = {},
): Promise<AppProcess[]> {
  const entries = options.listComm
    ? await options.listComm()
    : await listPidAndComm(options.env);
  const found: AppProcess[] = [];
  const matchesByBundle = new Map<string, boolean>();
  for (const entry of entries) {
    const bundle = bundleOfExecutable(entry.executable);
    if (bundle === null) continue;
    let matched = matchesByBundle.get(bundle);
    if (matched === undefined) {
      const actualId = options.readBundleId
        ? await options.readBundleId(bundle)
        : await readBundleIdentifier(bundle, bundleId, options.env);
      matched = actualId === bundleId;
      matchesByBundle.set(bundle, matched);
    }
    if (matched) found.push(entry);
  }
  return found;
}
