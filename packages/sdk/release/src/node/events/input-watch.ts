import { type FSWatcher, watch } from 'node:fs';
import path from 'node:path';
import { appsControlJournal } from '../../apps-control/journal.ts';
import { runQueueFile } from '../../run/admission-queue.ts';
import { runAdmissionsFile } from '../../run/admission-registry.ts';
import { runArrivalsFile } from '../../run/queue-arrivals.ts';
import { RELEASE_MEMORY_PAUSES } from '../memory/stand-pause.ts';
import { roots } from '../observation/observation-journal-layout.ts';

/**
 * Reading a catalog and a release index takes file locks in the watched directories.
 * Only committed inputs wake the indexer. A lock, temporary file, missing name or
 * the reader's own watermarks must never cause another read.
 */
export function watchEventInputs(input: {
  stateRoot: string;
  gateDir: string;
  publicationRoot: string;
  onChange: (file: string) => void;
}) {
  const sources: FSWatcher[] = [];
  let queue: { root: string; watcher: FSWatcher; pauseWatcher?: FSWatcher } | undefined;

  function subscribe(directory: string, accepts: (name: string) => boolean) {
    try {
      const watcher = watch(directory, { persistent: false }, (_event, file) => {
        if (file && accepts(file)) input.onChange(file);
      });
      // tolerates: the periodic pass covers unavailable filesystem notifications.
      watcher.on('error', () => undefined);
      return watcher;
    } catch {
      // tolerates: a source might not have created its directory yet.
      return undefined;
    }
  }

  function add(directory: string, accepts: (name: string) => boolean) {
    const watcher = subscribe(directory, accepts);
    if (watcher) sources.push(watcher);
  }

  const { stateRoot } = input;
  const journal = (name: string) => name === 'current.jsonl' || name === 'previous.jsonl';
  const json = (name: string) => !name.startsWith('.') && name.endsWith('.json');
  add(
    stateRoot,
    (name) =>
      name === 'catalog.json' || name === 'failure-events' || name === 'apps-control',
  );
  add(path.join(stateRoot, 'failure-events'), journal);
  add(appsControlJournal(stateRoot).directory, journal);
  add(input.gateDir, json);
  add(roots(input.publicationRoot).entries, json);
  add(
    path.join(path.dirname(stateRoot), 'node-release-observation'),
    (name) => name === 'index.json',
  );

  return {
    followQueue(root: string) {
      if (queue?.root === root) return;
      queue?.watcher.close();
      queue?.pauseWatcher?.close();
      const names = new Set(
        [runAdmissionsFile(root), runQueueFile(root), runArrivalsFile(root)].map((file) =>
          path.basename(file),
        ),
      );
      const watcher = subscribe(root, (name) => names.has(name));
      const pauseWatcher = subscribe(
        path.join(root, RELEASE_MEMORY_PAUSES),
        (name) => json(name) || name === 'history.jsonl',
      );
      queue = watcher
        ? { root, watcher, ...(pauseWatcher ? { pauseWatcher } : {}) }
        : undefined;
    },
    close() {
      queue?.watcher.close();
      queue?.pauseWatcher?.close();
      for (const watcher of sources) watcher.close();
    },
  };
}
