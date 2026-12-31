import path from 'node:path';
import { createPathWatch } from '../../../../src/path-watch.ts';
import { appsControlJournal } from '../../apps-control/journal.ts';
import { runAdmissionsFile, runQueueFile } from '../../run/admission-registry.ts';
import { runArrivalsFile } from '../../run/queue-arrivals.ts';
import { RELEASE_MEMORY_PAUSES } from '../memory/stand-pause.ts';
import { roots } from '../observation/observation-journal-layout.ts';

const json = (name: string) => !name.startsWith('.') && name.endsWith('.json');

/** What a pass found, whose changes the next one is woken by. */
export interface FollowedInputs {
  /** The directory of the queue; `null` on a node without one. */
  readonly queue: string | null;
  /** The roots that releases of this machine write their journals under. */
  readonly journals: readonly string[];
}

/**
 * Tells of each committed input of the event indexer, those that are not there yet included.
 *
 * Reading a catalog and a release index takes file locks in the watched directories.
 * Only committed inputs wake the indexer. A lock, a missing name or the reader's own
 * watermarks must never cause another read.
 */
export function watchEventInputs(input: {
  stateRoot: string;
  gateDir: string;
  publicationRoot: string;
  onChange: (file: string) => void;
}) {
  const { stateRoot } = input;
  const watch = createPathWatch(input.onChange);
  const journal = (directory: string) =>
    ['current.jsonl', 'previous.jsonl'].map((name) => ({
      path: path.join(directory, name),
    }));
  const fixed = [
    { path: path.join(stateRoot, 'catalog.json') },
    ...journal(path.join(stateRoot, 'failure-events')),
    ...journal(appsControlJournal(stateRoot).directory),
    { path: input.gateDir, directory: json },
    { path: roots(input.publicationRoot).entries, directory: json },
    { path: path.join(path.dirname(stateRoot), 'node-release-observation/index.json') },
  ];
  const ofQueue = (root: string) => {
    const pauses = path.join(root, RELEASE_MEMORY_PAUSES);
    return [
      { path: runAdmissionsFile(root) },
      { path: runQueueFile(root) },
      { path: runArrivalsFile(root) },
      { path: path.join(pauses, 'history.jsonl') },
      { path: pauses, directory: json },
    ];
  };
  return {
    follow: ({ queue, journals }: FollowedInputs): Promise<void> =>
      watch.update([
        ...fixed,
        ...(queue === null ? [] : ofQueue(queue)),
        ...journals.map((root) => ({ path: roots(root).entries, directory: json })),
      ]),
    failed: watch.failed,
    close: watch.close,
  };
}
