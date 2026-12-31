import path from 'node:path';
import {
  type WorkBackupIndex,
  WorkBackupIndexSchema,
  type WorkBackupSetting,
} from './contract.ts';
import { WorkBackupRefusal } from './refusal.ts';
import { keptByTime, withSnapshots } from './retention.ts';
import { openJson, sealJson } from './seal.ts';
import {
  INDEX_FILE,
  packFile,
  type StoreSpace,
  snapshotFile,
  type WorkBackupStore,
} from './store.ts';

const GB = 1024 ** 3;

/** A store with the key that opens it, and a folder of this run for what comes and goes. */
export interface OpenedStore {
  readonly store: WorkBackupStore;
  readonly setting: Pick<WorkBackupSetting, 'key' | 'quotaGb' | 'keepFreeGb'>;
  readonly recipient: string;
  readonly scratch: string;
}

export async function readIndex({
  store,
  setting,
  scratch,
}: Pick<OpenedStore, 'store' | 'scratch' | 'setting'>): Promise<WorkBackupIndex | null> {
  const file = path.join(scratch, 'index.read');
  if (!(await store.fetch(INDEX_FILE, file))) return null;
  return await openJson(file, setting.key, WorkBackupIndexSchema);
}

export async function writeIndex(
  { store, recipient, scratch }: OpenedStore,
  index: WorkBackupIndex,
): Promise<void> {
  const file = path.join(scratch, `index.${Bun.randomUUIDv7()}`);
  await sealJson({ value: index, recipient, out: file });
  await store.put(file, INDEX_FILE);
}

export interface Pruned {
  readonly index: WorkBackupIndex;
  readonly removed: readonly string[];
  readonly space: StoreSpace;
}

/**
 * Let go of the snapshots time no longer keeps, then of the oldest ones until `more` bytes fit under the quota. The
 * index is written before a file is removed: a run that ends between the two leaves files nobody names, which the
 * next one removes, and never an index that promises files that are gone.
 */
export async function prune(
  opened: OpenedStore,
  index: WorkBackupIndex,
  now: Date,
  more = 0,
): Promise<Pruned> {
  const { store, setting } = opened;
  let kept = keptByTime(index.snapshots, now);
  let current = index;
  const removed: string[] = [];

  async function settle(): Promise<void> {
    const gone = current.snapshots.filter((entry) => !kept.includes(entry));
    current = withSnapshots(current, kept);
    if (gone.length > 0) await writeIndex(opened, current);
    const live = new Set(
      kept.flatMap((entry) => [snapshotFile(entry.id), ...entry.packs.map(packFile)]),
    );
    await store.remove([...(await store.files())].filter((file) => !live.has(file)));
    removed.push(...gone.map((entry) => entry.id));
  }

  await settle();
  let space = await store.space();
  while (kept.length > 1 && space.usedBytes + more > setting.quotaGb * GB) {
    kept = kept.slice(1);
    await settle();
    space = await store.space();
  }
  return { index: current, removed, space };
}

/** Refuse to write what the store has no room for; the copies already there stay as they are. */
export function requireRoom(
  { store, setting }: OpenedStore,
  space: StoreSpace,
  more: number,
): void {
  const gb = (bytes: number): string => `${(bytes / GB).toFixed(2)} GB`;
  if (space.freeBytes - more < setting.keepFreeGb * GB)
    throw new WorkBackupRefusal(
      'work-backup-disk-short',
      `${store.name}: ${gb(space.freeBytes)} free, ${gb(more)} to write, and ${setting.keepFreeGb} GB have to stay free`,
    );
  if (space.usedBytes + more > setting.quotaGb * GB)
    throw new WorkBackupRefusal(
      'work-backup-quota',
      `${store.name}: it holds ${gb(space.usedBytes)} with one snapshot left, ${gb(more)} more are to be written, and its limit is ${setting.quotaGb} GB`,
    );
}
