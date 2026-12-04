import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  ambientEnvironmentWith,
  BUN_INSPECTOR_STRIPPED_ENVIRONMENT,
  commandText,
  runFiniteCommand,
} from '../command.ts';

export async function json(file: string): Promise<unknown> {
  return JSON.parse(await readFile(file, 'utf8'));
}

export function relativeFile(root: string, relative: string, label: string): string {
  const resolved = path.resolve(root, relative);
  const boundary = `${path.resolve(root)}${path.sep}`;
  if (!resolved.startsWith(boundary)) throw new Error(`${label} escapes consumer root`);
  return resolved;
}

/**
 * Consumer commands inherit the caller's tool resolution, including its declared shell
 * environment. Login profiles must not replace PATH between the runtime probe and gate.
 */
export function consumerShellCommand(command: string): readonly [string, ...string[]] {
  return ['bash', '--noprofile', '--norc', '-c', command];
}

/** A git listing or runtime probe: finite, and large enough for every tracked path of a big tree. */
const CAPTURE_TIMEOUT_MS = 5 * 60_000;
const CAPTURE_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

/**
 * Captured stdout of a short metadata command. Stdout alone is the answer and only its
 * trailing whitespace is dropped: a leading space can belong to a NUL-separated path.
 */
export async function metadataOutput(
  argv: readonly [string, ...string[]],
  cwd: string,
): Promise<{ exitCode: number; output: string }> {
  const outcome = await runFiniteCommand({
    argv,
    cwd,
    environment: ambientEnvironmentWith(BUN_INSPECTOR_STRIPPED_ENVIRONMENT),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: CAPTURE_MAX_OUTPUT_BYTES } },
    timeoutMs: CAPTURE_TIMEOUT_MS,
  });
  if (outcome.exitCode === null)
    throw new Error(`Command terminated by signal: ${outcome.signal}`);
  return {
    exitCode: outcome.exitCode,
    output: commandText(outcome, 'stdout', { trim: false }).trimEnd(),
  };
}
