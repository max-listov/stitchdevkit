import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { isMissing } from '../../../src/fs-presence.ts';
import { heldRunScope, sliceCgroupPath } from './envelope.ts';

const RUN_SCOPE_NAME = /^devkit-run-[0-9a-f]{12}\.scope$/;

/**
 * The run scopes in a slice that still hold a process, other than the one this process is in.
 *
 * Counting runs from the admission registry alone asks the runs that registered, and a run
 * that died without giving its place back is exactly the one that did not answer: eight scopes
 * lived two to three days on a shared node, each held open by a process supervisor its run had
 * started, while `concurrentRuns` read 1 against an empty registry. The cgroup is what the
 * kernel says is alive, and it is readable by every user, so the count here is of what is
 * running rather than of what said it was.
 *
 * A scope is live while `cgroup.events` says it is populated. One that vanished between the
 * listing and the read is gone, which is the same answer; a read that fails for any other
 * reason is not an answer and raises, because "cannot tell" read as "none" would admit every
 * run at once.
 */
export async function liveRunScopes(input: {
  slice: string;
  /** This process's cgroup: the scope it was started in is its own run, not another. */
  own?: string | null;
  cgroupRoot?: string;
}): Promise<string[]> {
  const directory = path.join(
    input.cgroupRoot ?? '/sys/fs/cgroup',
    sliceCgroupPath(input.slice),
  );
  const entries = await readdir(directory).catch((error: unknown) => {
    if (isMissing(error)) return [];
    throw error;
  });
  const own = heldRunScope(input.own ?? null, input.slice);
  const live: string[] = [];
  for (const name of entries.sort()) {
    if (!RUN_SCOPE_NAME.test(name) || name === own) continue;
    const events = await readFile(
      path.join(directory, name, 'cgroup.events'),
      'utf8',
    ).catch((error: unknown) => {
      if (isMissing(error)) return 'populated 0';
      throw error;
    });
    if (/^populated 1$/m.test(events)) live.push(name);
  }
  return live;
}
