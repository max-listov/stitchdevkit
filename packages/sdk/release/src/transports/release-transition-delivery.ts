import path from 'node:path';
import type { ReleaseTransition } from '../../../src/release-transition.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
import {
  REPOSITORY_CONTENT_MAX_BYTES,
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import {
  PRODUCT_VERSIONS_PROJECTION,
  productVersionsBySha,
} from '../product/product-release-registry.ts';
import { childFailureText } from './child-failure-text.ts';
import { buildRemoteShellCommand } from './remote-shell.ts';
import { targetSsh } from './target-ssh.ts';

/**
 * Write a transition into the node's state, where the running application reads it.
 *
 * The contract one consumer proved over a month of releases, now owned here:
 * the file is named by the invocation and written atomically; writing the same
 * transition again is not an error; a different transition under the same name
 * is refused; and an SSH failure is retried, because the operator's connection
 * is the one part of this that is expected to break.
 */
export async function deliverReleaseTransition(input: {
  config: ReleaseDeployConfig;
  directory: string;
  transition: ReleaseTransition;
  executables?: { ssh?: string };
  attempts?: number;
  pause?: (ms: number) => Promise<void>;
}): Promise<{ status: 'delivered' | 'replayed'; path: string }> {
  const ssh = input.executables?.ssh ?? 'ssh';
  const directory = path.join(
    releaseRuntimeRoot(input.config.project),
    'state',
    input.directory,
  );
  const file = path.join(directory, `${input.transition.invocationId}.json`);
  const content = Buffer.from(`${JSON.stringify(input.transition, null, 2)}\n`).toString(
    'base64',
  );
  const script = [
    'set -eu',
    'dir="$1"; file="$2"; tmp="$file.tmp-$$"',
    'mkdir -p "$dir"',
    'printf "%s" "$3" | base64 -d > "$tmp"',
    'if [ -e "$file" ]; then',
    '  if cmp -s "$tmp" "$file"; then rm -f "$tmp"; echo replayed; exit 0; fi',
    '  rm -f "$tmp"; echo "release-transition-conflict: $file holds another transition" >&2; exit 3',
    'fi',
    'mv "$tmp" "$file"',
    'echo delivered',
  ].join('\n');
  const attempts = input.attempts ?? 3;
  const pause = input.pause ?? ((ms: number) => Bun.sleep(ms));
  let lastFailure = '';
  const remote = await targetSsh({
    ssh,
    target: input.config.project,
    remote: buildRemoteShellCommand([
      'bash',
      '-c',
      script,
      'release-transition',
      directory,
      file,
      content,
    ]),
  });
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const outcome = await runStageCommand({
      command: remote.command,
      args: remote.args,
      cwd: input.config.projectRoot,
      descendants: remote.descendants,
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
    });
    if (outcome.exitCode === 0) {
      return {
        status: outcome.stdout.trim() === 'replayed' ? 'replayed' : 'delivered',
        path: file,
      };
    }
    if (outcome.exitCode === 3)
      throw new Error(childFailureText(outcome.stderr, 'no output'));
    lastFailure = childFailureText(outcome.stderr, `ssh exited ${outcome.exitCode}`);
    if (attempt < attempts) await pause(1_000 * attempt);
  }
  throw new Error(`release-transition-undelivered: ${lastFailure}`);
}

/**
 * Each release's product version by SHA, from the node's publication registry.
 * A project that publishes no product version answers with an empty map.
 *
 * The node sends the `sha → version` projection, not the registry file: the file
 * is dominated by artifact payloads the versions do not need, and reading it whole
 * made a data read carry the size of the release history. The capture budget is
 * therefore the repository-content one — the class of ballast a stage admits as
 * data — never `STAGE_OUTPUT_MAX_BYTES`, which bounds a stage command's diagnostics
 * and turned a grown registry into `host-command-output-budget-exceeded`.
 *
 * Measured on the projection: ~60 bytes per publication, so the content budget
 * admits on the order of a million publications before the read could matter — the
 * registry file that carried the same versions reached the old 1 MiB diagnostic
 * budget after about 72 publications (1 157 880 bytes over 80).
 */
export async function readNodeProductVersions(input: {
  config: ReleaseDeployConfig;
  executables?: { ssh?: string };
}): Promise<Map<string, string>> {
  const registryFile = input.config.project.productRelease?.registryFile;
  if (!registryFile) return new Map();
  const remote = await targetSsh({
    ssh: input.executables?.ssh ?? 'ssh',
    target: input.config.project,
    remote: buildRemoteShellCommand([
      'bash',
      '-c',
      'if [ -f "$1" ]; then bun -e "$2" "$1"; fi',
      'registry',
      registryFile,
      PRODUCT_VERSIONS_PROJECTION,
    ]),
  });
  const outcome = await runStageCommand({
    command: remote.command,
    args: remote.args,
    cwd: input.config.projectRoot,
    descendants: remote.descendants,
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: REPOSITORY_CONTENT_MAX_BYTES }, exit: 'judge' },
  });
  /* Absence is an empty map; an unreadable registry is a failure the operator sees. */
  if (outcome.exitCode !== 0)
    throw new Error(
      `release-transition-registry-unreadable: ${childFailureText(
        outcome.stderr,
        `ssh exited ${outcome.exitCode}`,
      )}`,
    );
  if (outcome.stdout.trim() === '') return new Map();
  return productVersionsBySha(outcome.stdout);
}
