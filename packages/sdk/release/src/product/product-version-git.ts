import {
  commandText,
  MAX_COMMAND_TIMEOUT_MS,
  runFiniteCommand,
} from '../../../src/command.ts';
import { overranCommandBound } from '../../../src/command-error.ts';
import { REPOSITORY_CONTENT_MAX_BYTES } from '../engine/command.ts';
import type { ReleaseUnit } from '../release/unit-contract.ts';

interface GitResult {
  code: number;
  out: string;
  error: string;
}

const DEFAULT_PRODUCT_VERSION_GIT_TIMEOUT_MS = 60_000;
export const DEFAULT_PRODUCT_VERSION_PUSH_TIMEOUT_MS = 300_000;

export async function runProductVersionGit(
  root: string,
  args: string[],
  options: { trim?: boolean; timeoutMs?: number } = {},
): Promise<GitResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_PRODUCT_VERSION_GIT_TIMEOUT_MS;
  let result: Awaited<ReturnType<typeof runFiniteCommand>>;
  try {
    result = await runFiniteCommand({
      argv: ['git', ...args],
      cwd: root,
      // The version commit is authored with whatever identity the operator's git configuration
      // gives; a declared empty environment has no HOME and no configuration to read.
      environment: 'ambient',
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: REPOSITORY_CONTENT_MAX_BYTES } },
      timeoutMs,
    });
  } catch (cause) {
    if (overranCommandBound(cause, 'timeout'))
      throw new Error(
        `product-version-git-timeout: git ${args[0]} timed out after ${timeoutMs} ms`,
        { cause },
      );
    throw cause;
  }
  if (result.exitCode === null)
    throw new Error(
      `product-version-git-failed: git ${args[0]}: terminated by ${result.signal}`,
    );
  return {
    code: result.exitCode,
    out: commandText(result, 'stdout', { trim: options.trim ?? true }),
    error: commandText(result, 'stderr', { trim: true }),
  };
}

export async function productVersionGit(
  root: string,
  args: string[],
  options: { trim?: boolean; timeoutMs?: number } = {},
): Promise<string> {
  const result = await runProductVersionGit(root, args, options);
  if (result.code !== 0)
    throw new Error(`product-version-git-failed: git ${args[0]}: ${result.error}`);
  return result.out;
}

/**
 * The commits whose proof admits a name for `head`: `head` itself, and for a version commit of
 * this unit — its tag on it, and nothing changed from its first parent but the unit's own manifest,
 * members and changelog — also that parent, whose source the version commit only numbers. Named
 * again with another composition, it is admitted by a gate of either.
 */
export async function namedSources(
  root: string,
  unit: ReleaseUnit,
  head: string,
  tagged: string | null,
): Promise<string[]> {
  if (tagged !== head) return [head];
  const parent = await runProductVersionGit(root, [
    'rev-parse',
    '--verify',
    '--quiet',
    `${head}^1`,
  ]);
  if (parent.code !== 0) return [head];
  const changed = (
    await productVersionGit(root, ['diff', '--name-only', '-z', parent.out, head])
  )
    .split('\0')
    .filter(Boolean);
  const own = new Set([...unit.members, unit.manifest, unit.changelog]);
  return changed.length > 0 && changed.every((file) => own.has(file))
    ? [head, parent.out]
    : [head];
}

export async function taggedCommit(root: string, tag: string): Promise<string | null> {
  const result = await runProductVersionGit(root, [
    'rev-parse',
    '--verify',
    '--quiet',
    `refs/tags/${tag}^{commit}`,
  ]);
  return result.code === 0 ? result.out : null;
}

/**
 * The branch at `sha` and every tag of the release leave for origin in one atomic push, or none
 * does. Each tag must name `sha`; an origin that already holds them all, or whose branch has since
 * moved past `sha`, is left as it is when the push is resumed, and `observe` only asks whether it
 * holds them.
 */
export async function publishProductVersion(
  root: string,
  branch: string,
  sha: string,
  tags: readonly [string, ...string[]],
  options?:
    | { resume: () => Promise<void>; pushTimeoutMs?: number }
    | { observe: true }
    | { pushTimeoutMs?: number },
): Promise<void> {
  const pushTimeoutMs =
    options && 'pushTimeoutMs' in options ? options.pushTimeoutMs : undefined;
  if (
    pushTimeoutMs !== undefined &&
    (!Number.isSafeInteger(pushTimeoutMs) ||
      pushTimeoutMs <= 0 ||
      pushTimeoutMs > MAX_COMMAND_TIMEOUT_MS)
  )
    throw new Error(
      `product-version-push-timeout-invalid: pushTimeoutMs must be an integer between 1 and ${MAX_COMMAND_TIMEOUT_MS} ms (got ${String(pushTimeoutMs)})`,
    );
  const remotes = (await productVersionGit(root, ['remote'])).split('\n');
  if (!remotes.includes('origin')) {
    if (options && 'observe' in options)
      throw new Error('product-candidate-not-published: origin is missing');
    return;
  }
  const branchRef = `refs/heads/${branch}`;
  const tagged: { ref: string; object: string }[] = [];
  for (const tag of tags) {
    const ref = `refs/tags/${tag}`;
    const [object, commit] = (
      await productVersionGit(root, [
        '--no-replace-objects',
        'rev-parse',
        ref,
        `${ref}^{commit}`,
      ])
    ).split('\n');
    if (!object || commit !== sha)
      throw new Error(`product-version-tag-moved: ${ref} does not name ${sha}`);
    tagged.push({ ref, object });
  }
  let branchSource = sha;
  if (options && ('observe' in options || 'resume' in options)) {
    const refs = (
      await productVersionGit(root, [
        'ls-remote',
        '--refs',
        'origin',
        branchRef,
        ...tagged.map((tag) => tag.ref),
      ])
    ).split('\n');
    const publishedBranch = refs
      .find((row) => row.endsWith(`\t${branchRef}`))
      ?.split('\t')[0];
    const tagsMatch = tagged.every((tag) => refs.includes(`${tag.object}\t${tag.ref}`));
    if ('observe' in options) {
      if (publishedBranch !== sha || !tagsMatch)
        throw new Error(
          `product-candidate-not-published: origin must hold ${branchRef} at ${sha} and ${tagged.map((tag) => `${tag.ref} at ${tag.object}`).join(', ')}`,
        );
      return;
    }
    if (publishedBranch && publishedBranch !== sha) {
      // A different clone may have advanced the branch since this clone last fetched.
      const present = await runProductVersionGit(root, [
        '--no-replace-objects',
        'cat-file',
        '-e',
        `${publishedBranch}^{commit}`,
      ]);
      if (present.code !== 0)
        await productVersionGit(root, [
          'fetch',
          '--quiet',
          '--no-tags',
          '--no-write-fetch-head',
          '--refmap=',
          'origin',
          publishedBranch,
        ]);
      const descendant = await runProductVersionGit(root, [
        '--no-replace-objects',
        'merge-base',
        '--is-ancestor',
        sha,
        publishedBranch,
      ]);
      if (descendant.code === 0) branchSource = publishedBranch;
    }
    if (publishedBranch === branchSource && tagsMatch) return;
    await options.resume();
  }
  await productVersionGit(
    root,
    [
      'push',
      '--quiet',
      '--atomic',
      'origin',
      `${branchSource}:${branchRef}`,
      ...tagged.map((tag) => `${tag.object}:${tag.ref}`),
    ],
    { timeoutMs: pushTimeoutMs ?? DEFAULT_PRODUCT_VERSION_PUSH_TIMEOUT_MS },
  );
}
