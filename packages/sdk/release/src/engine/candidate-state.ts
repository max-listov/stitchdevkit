import { lstat, realpath, rename, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { runStageCommand, STAGE_QUERY_TIMEOUT_MS } from './command.ts';
import type { ReleaseLayout } from './layout.ts';

/**
 * The declared state directories that stand in the candidate tree as content of their own,
 * not as the link into the state root a release binds them to, and that the repository does
 * not track. Only a command run in the tree can have made one.
 */
export async function strayStateIn(
  layout: Pick<ReleaseLayout, 'releaseRoot' | 'stateRoot' | 'projectStateDirectories'>,
): Promise<string[]> {
  // tolerates: a state root not made yet binds nothing, so nothing resolves into it.
  const stateRoot = await realpath(layout.stateRoot).catch(() => null);
  const present: string[] = [];
  for (const directory of layout.projectStateDirectories) {
    const candidate = path.join(layout.releaseRoot, directory);
    // tolerates: an entry that is not there, or a release root not made yet, holds no state.
    const entry = await lstat(candidate).catch(() => null);
    if (!entry || entry.isSymbolicLink()) continue;
    /* A declared directory nested in a bound one is reached through its parent's link. */
    // tolerates: an entry that vanished between the two reads is not there.
    const resolved = await realpath(candidate).catch(() => null);
    if (
      resolved !== null &&
      stateRoot !== null &&
      (resolved === stateRoot || resolved.startsWith(`${stateRoot}${path.sep}`))
    )
      continue;
    present.push(directory);
  }
  if (present.length === 0) return [];
  /* What the repository ships is refused when the release binds its state, by that name. */
  const tracked = await runStageCommand({
    command: 'git',
    args: ['-C', layout.releaseRoot, 'ls-files', '-z', '--', ...present],
    cwd: layout.releaseRoot,
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: 1024 * 1024, trim: false }, exit: 'judge' },
  });
  const shipped = tracked.stdout.split('\0').filter(Boolean);
  return present.filter(
    (directory) =>
      !shipped.some((file) => file === directory || file.startsWith(`${directory}/`)),
  );
}

/**
 * The refusal of a stage after which a declared state directory stands in the candidate.
 *
 * The check used to run once, when the build stage bound the release to its state. So a
 * directory the tests of an earlier stage had written was refused at `build`, and the verdict
 * named the build command, which exited 0, as the last command. By then the version had been
 * named, tagged and pushed for a release that did not serve. Each stage that runs commands in
 * the candidate is now checked when it ends. The verdict names the stage and its commands,
 * and the stages after it never run.
 */
export function strayStateRefusal(input: {
  stage: string;
  appeared: readonly string[];
  commands: readonly string[];
}): string {
  const commands = input.commands.slice(-5);
  return `Declared state directory ${input.appeared.join(', ')} appeared in the candidate during stage ${input.stage}${
    commands.length > 0
      ? `, which ran ${commands.map((command) => `\`${command}\``).join(', ')}`
      : ''
  }; it is declared state, and a command run in the candidate writes state under the root the release gives it in DEVKIT_RELEASE_STATE_ROOT (applicationStateRoot() from stitchdevkit/runtime), not into the tree`;
}

/** Point one bound link at `target` by renaming a fresh link over it: the path never goes missing. */
async function repoint(link: string, target: string): Promise<void> {
  const fresh = `${link}.repoint-${process.pid}`;
  await rm(fresh, { force: true });
  await symlink(path.relative(path.dirname(link), target), fresh, 'dir');
  await rename(fresh, link);
}

/**
 * Run `action` with the candidate's bound state links pointing at the gates' root, and point them
 * back at the deployment's state however it ends.
 *
 * Database gates run after the release has bound its state. The declared directories in the
 * candidate are then links into the state the serving release reads, and a gate that wrote
 * `data/…` relative to the tree wrote there. For the length of the stage they lead to the gates'
 * root. A run that dies inside it leaves links into that root, and binding puts them back
 * (`bindReleaseStateDirectories`).
 */
export async function withStateLinksAt<T>(
  layout: Pick<ReleaseLayout, 'releaseRoot' | 'stateRoot' | 'projectStateDirectories'>,
  gateRoot: string,
  action: () => Promise<T>,
): Promise<T> {
  // tolerates: a state root not made yet has bound nothing.
  const stateRoot = await realpath(layout.stateRoot).catch(() => null);
  const moved: { link: string; deployment: string }[] = [];
  if (stateRoot !== null)
    for (const directory of [...layout.projectStateDirectories].sort()) {
      const link = path.join(layout.releaseRoot, directory);
      // tolerates: an entry that is not there was not bound.
      const entry = await lstat(link).catch(() => null);
      if (!entry?.isSymbolicLink()) continue;
      const deployment = path.join(layout.stateRoot, directory);
      // tolerates: a link whose target is gone is not a binding of this release.
      if (
        (await realpath(link).catch(() => null)) !==
        (await realpath(deployment).catch(() => undefined))
      )
        continue;
      await mkdirExactMode(path.join(gateRoot, directory), {
        mode: 0o750,
        recursive: true,
      });
      await repoint(link, path.join(gateRoot, directory));
      moved.push({ link, deployment });
    }
  try {
    return await action();
  } finally {
    for (const { link, deployment } of moved.reverse()) await repoint(link, deployment);
  }
}
