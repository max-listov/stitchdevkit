import { mkdtemp, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { buildOnceUnderHold, publishByRename } from '../../../src/process-hold.ts';

async function exists(file: string): Promise<boolean> {
  // tolerates: a path that is not there yet, which is the answer.
  return (await stat(file).catch(() => null)) !== null;
}

/**
 * Publish the directory `target` once among every process of a run that asks for it at the same
 * time: a fixture build shared by the run's test files, named by its caller after what it was built
 * from, never after a path or a time.
 *
 * The first to miss holds the name (`<target>.hold`, `buildOnceUnderHold`), builds into a private
 * directory beside it and publishes that by one rename; the others wait for the published directory
 * and read it. A holder that died is cleared and its build taken over, a build that fails leaves the
 * name free for the next caller, and a holder that builds past `holdLimitMs` stops the wait with a
 * refusal naming it. Several test files start together after an edit, and each built its own copy
 * of the same bytes before.
 */
export async function publishOnce(
  target: string,
  build: (scratch: string) => Promise<void>,
  holdLimitMs: number,
): Promise<void> {
  const hold = `${target}.hold`;
  await buildOnceUnderHold({
    hold,
    reuse: () => exists(target),
    build: () => builtAndPublished(target, build),
    holdLimitMs,
    expired: (holder) =>
      new Error(
        `fixture-build-hold-expired: ${hold} is held by ${holder ?? 'a process that named no pid'} and ${target} was never published`,
      ),
  });
}

async function builtAndPublished(
  target: string,
  build: (scratch: string) => Promise<void>,
): Promise<void> {
  const scratch = await mkdtemp(path.join(path.dirname(target), 'build-'));
  try {
    await build(scratch);
    /* A name published by a holder that took over after this one was thought dead stands. */
    await publishByRename(scratch, target);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
