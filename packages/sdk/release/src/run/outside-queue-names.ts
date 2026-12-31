import { errorRecordText } from '../engine/error-record.ts';
import { type NodeOutsideQueue, resolveNodeOutsideQueue } from './outside-queue-node.ts';

/** How long one answer stands: a wait asks every five seconds, and a build lasts longer. */
const NAMES_STAND_MS = 60_000;
/** A run without `--wait` gets its refusal after this, so the window is short. */
const NAMES_WINDOW_SECONDS = 1;
const NAMED_WORK = 3;

/**
 * Who keeps the machine busy beside the queue, for a run that waits for the load to pass.
 *
 * The load average counts all work of the machine and names none of it. A run that waited read a number,
 * and nobody could say whom to ask. Only heavy work is named, by the setting `outside-queue` of the node, and
 * nothing where the node declares none. DevKit does not slow that work down: it belongs to a session, and a
 * process put into the background cannot be told from one that its owner put there.
 */
export function createOutsideNames(input: {
  profileFile: string | undefined;
  resolve?: () => Promise<NodeOutsideQueue>;
  now?: () => number;
}): () => Promise<string> {
  const now = input.now ?? (() => performance.now());
  let last: { text: string; at: number } | null = null;
  const measure = async (): Promise<string> => {
    const node = await (
      input.resolve ?? (() => resolveNodeOutsideQueue(input.profileFile))
    )();
    if (node.status !== 'declared') return '';
    const found = await node.measure({ seconds: NAMES_WINDOW_SECONDS });
    if (found.length === 0) return ' No heavy work was seen outside the queue.';
    const names = found.slice(0, NAMED_WORK).map((entry) => {
      const work = entry.build
        ? `${JSON.stringify(entry.build.command)} (PID ${entry.build.pid})`
        : (entry.cgroup ?? 'unnamed work');
      const owner = entry.project ?? entry.directory;
      return `${owner === null ? '' : `${owner}: `}${work}, ${entry.cpuPercent}% CPU`;
    });
    const more = found.length - names.length;
    return ` Outside the queue work now: ${names.join('; ')}${more > 0 ? `, and ${more} more` : ''}.`;
  };
  return async () => {
    if (last !== null && now() - last.at < NAMES_STAND_MS) return last.text;
    // tolerates: the run waits for the load whoever makes it; that nobody could be named is said.
    const text = await measure().catch(
      (error: unknown) =>
        ` The work outside the queue could not be measured: ${errorRecordText(error)}.`,
    );
    last = { text, at: now() };
    return text;
  };
}
