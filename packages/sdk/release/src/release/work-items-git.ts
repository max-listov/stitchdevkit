import { createHash } from 'node:crypto';
import { ambientEnvironmentWithoutInspector } from '../../../src/command.ts';
import { commandText, runFiniteCommand } from '../../../src/index.ts';

const GIT_QUERY_TIMEOUT_MS = 10_000;
const GIT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

export function gitBlobId(bytes: Uint8Array): string {
  return createHash('sha1')
    .update(`blob ${bytes.byteLength}\0`)
    .update(bytes)
    .digest('hex');
}

export async function runGitText(
  cwd: string,
  args: readonly string[],
  options?: { trim?: boolean },
): Promise<{ ok: boolean; stdout: string }> {
  const result = await runFiniteCommand({
    argv: ['git', ...args],
    cwd,
    environment: ambientEnvironmentWithoutInspector(),
    descendants: 'terminate-after-leader',
    timeoutMs: GIT_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: GIT_MAX_OUTPUT_BYTES } },
  });
  return {
    ok: result.exitCode === 0,
    stdout: commandText(result, 'stdout', { trim: options?.trim ?? true }),
  };
}

export async function runGitBytes(
  cwd: string,
  args: readonly string[],
): Promise<Uint8Array | null> {
  const result = await runFiniteCommand({
    argv: ['git', ...args],
    cwd,
    environment: ambientEnvironmentWithoutInspector(),
    descendants: 'terminate-after-leader',
    timeoutMs: GIT_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: GIT_MAX_OUTPUT_BYTES } },
  });
  return result.exitCode === 0 ? result.stdout : null;
}

/**
 * Parse `git -c core.quotePath=false diff --name-status -M --diff-filter=AR -z` output,
 * returning the destination repository path for every added (`A`) or renamed (`R*`) file.
 */
export function parseAddedOrRenamedPaths(raw: string): string[] {
  const tokens = raw.split('\0');
  const paths: string[] = [];
  for (let index = 0; index < tokens.length; ) {
    const status = tokens[index];
    if (!status) {
      index += 1;
      continue;
    }
    if (status.startsWith('R')) {
      const destination = tokens[index + 2];
      if (destination) paths.push(destination);
      index += 3;
      continue;
    }
    if (status.startsWith('A')) {
      const added = tokens[index + 1];
      if (added) paths.push(added);
      index += 2;
      continue;
    }
    index += 2;
  }
  return paths;
}

export async function commitEpochMs(
  repositoryRoot: string,
  rev: string,
): Promise<number | null> {
  const shown = await runGitText(repositoryRoot, ['show', '-s', '--format=%ct', rev]);
  if (!shown.ok || !/^\d+$/u.test(shown.stdout)) return null;
  return Number(shown.stdout) * 1_000;
}
