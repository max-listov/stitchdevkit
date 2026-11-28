import { writeSync } from 'node:fs';
import path from 'node:path';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import { readStagedContentDigest } from './local-check-index-content.ts';

const OBJECT_ID_BYTES: Readonly<Record<string, number>> = { sha1: 20, sha256: 32 };

/**
 * Watch the review buffer while a check runs, and say so when it changed; never fail the check
 * for it and never restore it over a concurrent user's write.
 *
 * The buffer is what is staged — paths, modes, object ids, stages — not the bytes of the index
 * file: a `git status` from an IDE or a neighbouring session refreshes the file's stat cache
 * without staging anything, and that is not a change (`local-check-index-content.ts`).
 *
 * The check proves a snapshot of the working tree taken into an index of its own, so what the owner
 * stages while it runs cannot make the result wrong, and a person reviewing and accepting changes
 * is the normal use of that time. Failing a green run for it taught people to stand still for
 * minutes. What the check must never do is write to the owner's buffer itself, and that is a
 * property of the check, asserted by its tests (a clean buffer stays byte-identical across a run),
 * not something to be inferred at run time from a difference that the owner's own `git add` makes
 * too. So a difference is reported in the line the check prints and in its result, and the
 * result says it is about the snapshot taken at the start.
 */
export async function observeLocalIndex<T>(
  root: string,
  action: () => Promise<T>,
): Promise<{ value: T; changed: boolean }> {
  const location = await runStageCommand({
    command: 'git',
    args: ['rev-parse', '--git-path', 'index'],
    cwd: root,
    env: { GIT_INDEX_FILE: undefined, GIT_OPTIONAL_LOCKS: '0' },
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
  });
  const file = path.resolve(root, location.stdout);
  const format = await runStageCommand({
    command: 'git',
    args: ['rev-parse', '--show-object-format'],
    cwd: root,
    env: { GIT_INDEX_FILE: undefined, GIT_OPTIONAL_LOCKS: '0' },
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
  });
  const oidBytes = OBJECT_ID_BYTES[format.stdout];
  if (oidBytes === undefined)
    throw new Error(
      `local-check-index-unreadable: object format ${format.stdout} is not sha1 or sha256`,
    );
  const indexDigest = (target: string) => readStagedContentDigest(target, oidBytes);
  const before = indexDigest(file);
  let reported = false;
  const observe = (phase: string): boolean => {
    const after = indexDigest(file);
    const changed = before !== after;
    if (!reported || changed) {
      writeSync(
        2,
        `${JSON.stringify({ localCheckIndex: { path: file, before, after, phase, status: changed ? 'changed' : 'unchanged' } })}\n`,
      );
      reported = true;
    }
    return changed;
  };
  /* An interrupted check has no verdict to qualify; what is staged at that moment is still named. */
  const onExit = () => {
    try {
      observe('exit');
    } catch (error) {
      writeSync(2, `local-check-index-verification-failed: ${String(error)}\n`);
    }
  };
  const signals: NodeJS.Signals[] = ['SIGTERM', 'SIGINT', 'SIGHUP'];
  const onSignal = (signal: NodeJS.Signals) => {
    onExit();
    process.removeListener(signal, onSignal);
    // The scratch owner handles its own cleanup and re-raises when present.
    if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
  };
  process.on('exit', onExit);
  for (const signal of signals) process.prependListener(signal, onSignal);
  let outcome: { ok: true; value: T } | { ok: false; error: unknown };
  try {
    outcome = { ok: true, value: await action() };
  } catch (error) {
    outcome = { ok: false, error };
  } finally {
    process.removeListener('exit', onExit);
    for (const signal of signals) process.removeListener(signal, onSignal);
  }
  const changed = observe(outcome.ok ? 'success' : 'failure');
  if (!outcome.ok) throw outcome.error;
  return { value: outcome.value, changed };
}
