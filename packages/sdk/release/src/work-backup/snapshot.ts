import { constants, copyFile, mkdir, rename, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { z } from 'zod';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import {
  FileChangedWhileHashingError,
  fileSha256WithStats,
} from '../../../src/file-sha256.ts';
import { withRunScratch } from '../../../src/run-scratch.ts';
import { awakeSeconds } from './awake.ts';
import { requireTools } from './commands.ts';
import type {
  CopiedFile,
  CopiedFolder,
  DevkitBackupOutput,
  WorkBackupIndex,
  WorkBackupMarkSchema,
  WorkBackupSetting,
  WorkBackupSnapshot,
  WorkBackupStatus,
} from './contract.ts';
import { withBackupLock } from './lock.ts';
import { WorkBackupRefusal } from './refusal.ts';
import {
  type OpenedStore,
  prune,
  readIndex,
  requireRoom,
  writeIndex,
} from './repository.ts';
import { type FoundFolder, type FoundWork, findWork } from './scan.ts';
import { recipientOf, sealFolder, sealJson } from './seal.ts';
import { readStatus, writeStatus } from './status.ts';
import {
  MARK_FILE,
  openStore,
  packFile,
  type StoreSpace,
  snapshotFile,
} from './store.ts';

type Saved = Extract<DevkitBackupOutput, { schema: 'work-backup-saved/v1' }>;

/** A copy waits for a heavy run to end, but not for longer than this since the last one. */
const POSTPONED_AT_MOST_SECONDS = 2 * 3_600;

export interface SnapshotInput {
  readonly setting: WorkBackupSetting;
  readonly leaveOut: Readonly<Record<string, string>>;
  /** The folder of the projects. */
  readonly root: string;
  readonly stateFolder: string;
  readonly now?: () => Date;
  readonly awake?: () => Promise<number>;
  readonly ssh?: string;
  /** Whether a heavy run holds this machine now. */
  readonly busy?: () => Promise<boolean>;
  /** Say what would be copied and write nothing. */
  readonly plan?: boolean;
}

const idOf = (now: Date): string => now.toISOString().replace(/[-:.]/g, '');

/** The digest of a file, or `null` while somebody writes it: a log is never still, and its copy is. */
async function digestUnlessWritten(
  file: string,
): Promise<{ sha256: string; bytes: number } | null> {
  try {
    const { sha256, metadata } = await fileSha256WithStats(file);
    return { sha256, bytes: metadata.size };
  } catch (error) {
    if (error instanceof FileChangedWhileHashingError) return null;
    throw error;
  }
}

/**
 * The new contents of one snapshot. A file is copied first and the copy is what gets its digest, so a file somebody
 * writes at that moment is in the store under the name of the bytes that are there.
 */
function createStage(folder: string, known: Readonly<Record<string, string>>) {
  const contents = path.join(folder, 'contents');
  const added = new Map<string, number>();
  let copies = 0;
  return {
    added,
    /** Take a file and say under which digest it is kept. */
    take: async (from: string): Promise<{ sha256: string; bytes: number }> => {
      const before = await digestUnlessWritten(from);
      if (
        before !== null &&
        (known[before.sha256] !== undefined || added.has(before.sha256))
      )
        return before;
      copies += 1;
      const copy = path.join(folder, `copy-${copies}`);
      await copyFile(from, copy, constants.COPYFILE_FICLONE);
      const { sha256, metadata } = await fileSha256WithStats(copy);
      if (known[sha256] === undefined && !added.has(sha256)) {
        await mkdir(contents, { recursive: true });
        await rename(copy, path.join(contents, sha256));
        added.set(sha256, metadata.size);
      }
      return { sha256, bytes: metadata.size };
    },
  };
}

type Stage = ReturnType<typeof createStage>;

async function copyFolder(
  found: FoundFolder,
  stage: Stage,
  unread: WorkBackupSnapshot['unread'],
): Promise<CopiedFolder> {
  const files: CopiedFile[] = [];
  for (const file of found.files) {
    if (file.kind === 'link') {
      files.push(file);
      continue;
    }
    try {
      const { sha256, bytes } = await stage.take(file.from);
      files.push({ kind: 'file', path: file.path, mode: file.mode, bytes, sha256 });
    } catch (error) {
      unread.push({
        path: `${found.name}/${file.path}`,
        why: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const { repository } = found;
  return {
    name: found.name,
    repository:
      repository === null
        ? null
        : {
            remote: repository.remote,
            branch: repository.branch,
            head: repository.head,
            deleted: [...repository.deleted],
            commits:
              repository.bundle === null ? null : await stage.take(repository.bundle),
            stashes: [...repository.stashes],
          },
    files,
  };
}

const digestsOf = (folders: readonly CopiedFolder[]): string[] =>
  folders.flatMap((folder) => [
    ...folder.files.flatMap((file) => (file.kind === 'file' ? [file.sha256] : [])),
    ...(folder.repository?.commits ? [folder.repository.commits.sha256] : []),
  ]);

const countsOf = (work: FoundWork): Saved['copied'] => ({
  folders: work.folders.length,
  files: work.folders.reduce((sum, folder) => sum + folder.files.length, 0),
  bytes: work.folders.reduce(
    (sum, folder) =>
      sum +
      folder.files.reduce((of, file) => of + (file.kind === 'file' ? file.bytes : 0), 0),
    0,
  ),
});

/** The index as the store can keep its word: a pack that is not there takes its contents and snapshots along. */
async function soundIndex(
  opened: OpenedStore,
): Promise<{ index: WorkBackupIndex; lost: number }> {
  const index = (await readIndex(opened)) ?? {
    schema: 'work-backup-index/v1',
    snapshots: [],
    contents: {},
  };
  const there = await opened.store.files();
  const sound = index.snapshots.filter((entry) =>
    entry.packs.every((pack) => there.has(packFile(pack))),
  );
  return {
    index: {
      ...index,
      snapshots: sound,
      contents: Object.fromEntries(
        Object.entries(index.contents).filter(([, pack]) => there.has(packFile(pack))),
      ),
    },
    lost: index.snapshots.length - sound.length,
  };
}

async function save(
  input: SnapshotInput,
  scratch: string,
  now: Date,
): Promise<{ saved: Saved; entry: WorkBackupIndex['snapshots'][number] | null }> {
  const { setting, root } = input;
  const recipient = await recipientOf(setting.key);
  const bundles = path.join(scratch, 'bundles');
  await mkdir(bundles);
  const work = await findWork({
    root,
    leaveOut: input.leaveOut,
    folderBytes: setting.folderGb * 1024 ** 3,
    scratch: bundles,
  });
  const answer: Pick<Saved, 'schema' | 'store' | 'copied' | 'leftOut'> = {
    schema: 'work-backup-saved/v1',
    store: setting.store,
    copied: countsOf(work),
    leftOut: [...work.leftOut],
  };
  if (input.plan)
    return {
      saved: {
        ...answer,
        outcome: 'planned',
        snapshot: null,
        added: { files: 0, bytes: 0 },
        removed: [],
        storeBytes: null,
        freeBytes: null,
        unread: [...work.unread],
        said: null,
      },
      entry: null,
    };

  const store = openStore(setting.store, input.ssh);
  const opened: OpenedStore = { store, setting, recipient, scratch };
  await store.prepare();
  const { index, lost } = await soundIndex(opened);
  const stage = createStage(scratch, index.contents);
  const unread = [...work.unread];
  const folders: CopiedFolder[] = [];
  for (const found of work.folders) folders.push(await copyFolder(found, stage, unread));
  const content = canonicalDigest([folders, work.leftOut, unread]);
  const last = index.snapshots.at(-1);
  const whole = unread.length === 0;
  const lostSaid =
    lost === 0
      ? null
      : `${lost} earlier snapshots lost a pack in the store and are dropped`;

  if (last?.content === content) {
    const pruned = await prune(opened, index, now);
    return {
      saved: {
        ...answer,
        outcome: whole ? 'unchanged' : 'incomplete',
        snapshot: last.id,
        added: { files: 0, bytes: 0 },
        removed: [...pruned.removed],
        storeBytes: pruned.space.usedBytes,
        freeBytes: pruned.space.freeBytes,
        unread,
        said: lostSaid,
      },
      entry: last,
    };
  }

  const id = idOf(now);
  let packBytes = 0;
  const pack = path.join(scratch, 'pack');
  if (stage.added.size > 0) {
    await sealFolder({ stage: scratch, recipient, out: pack });
    packBytes = (await stat(pack)).size;
  }
  const pruned = await prune(opened, index, now, packBytes);
  requireRoom(opened, pruned.space, packBytes);
  if (packBytes > 0) await store.put(pack, packFile(id));

  const digests = digestsOf(folders);
  /* Making room may have let go of a pack this snapshot counted on; it is found here and never in a restore. */
  const packs = new Set<string>();
  for (const digest of digests) {
    const lies = stage.added.has(digest) ? id : pruned.index.contents[digest];
    if (lies === undefined)
      throw new WorkBackupRefusal(
        'work-backup-quota',
        `${store.name}: making room removed files this snapshot shares with an earlier one; the next run writes them again`,
      );
    packs.add(lies);
  }
  const at = now.toISOString();
  const manifest = path.join(scratch, 'snapshot');
  await sealJson({
    value: {
      schema: 'work-backup-snapshot/v1',
      id,
      at,
      machine: os.hostname(),
      root,
      folders,
      leftOut: answer.leftOut,
      unread,
    } satisfies WorkBackupSnapshot,
    recipient,
    out: manifest,
  });
  await store.put(manifest, snapshotFile(id));
  const entry = { id, at, content, whole, packs: [...packs].sort() };
  await writeIndex(opened, {
    ...pruned.index,
    snapshots: [...pruned.index.snapshots, entry],
    contents: {
      ...pruned.index.contents,
      ...Object.fromEntries([...stage.added.keys()].map((digest) => [digest, id])),
    },
  });
  const space = await store.space();
  return {
    saved: {
      ...answer,
      outcome: whole ? 'saved' : 'incomplete',
      snapshot: id,
      added: { files: stage.added.size, bytes: packBytes },
      removed: [...pruned.removed],
      storeBytes: space.usedBytes,
      freeBytes: space.freeBytes,
      unread,
      said: lostSaid,
    },
    entry,
  };
}

async function markSuccess(
  input: SnapshotInput,
  scratch: string,
  mark: { at: string; snapshot: string } & StoreSpace,
): Promise<void> {
  const file = path.join(scratch, 'mark');
  await writeFile(
    file,
    `${JSON.stringify({
      schema: 'work-backup-mark/v1',
      at: mark.at,
      snapshot: mark.snapshot,
      storeBytes: mark.usedBytes,
      freeBytes: mark.freeBytes,
    } satisfies z.infer<typeof WorkBackupMarkSchema>)}\n`,
  );
  await openStore(input.setting.store, input.ssh).put(file, MARK_FILE);
}

/**
 * Copy the unpublished work of this machine into the store. Only a copy that holds all of it counts as a success:
 * one with files that could not be read is kept, and the age of the last whole one goes on growing.
 */
export async function takeSnapshot(input: SnapshotInput): Promise<Saved> {
  requireTools(['git', 'tar', 'zstd', 'age', 'age-keygen']);
  const now = (input.now ?? (() => new Date()))();
  const awake = input.awake ?? awakeSeconds;
  if (input.plan)
    return await withRunScratch(
      { prefix: 'devkit-work-backup' },
      async ({ root }) => (await save(input, root, now)).saved,
    );
  return await withBackupLock(input.stateFolder, () => underLock(input, now, awake));
}

async function underLock(
  input: SnapshotInput,
  now: Date,
  awake: () => Promise<number>,
): Promise<Saved> {
  const at = now.toISOString();
  const before = await readStatus(input.stateFolder);
  /* Another store has none of the earlier copies. */
  const success = before?.store === input.setting.store ? before.success : null;
  const remember = (
    last: Omit<WorkBackupStatus['last'], 'at'>,
    reached = success,
  ): Promise<void> =>
    writeStatus(input.stateFolder, {
      schema: 'work-backup-status/v1',
      store: input.setting.store,
      last: { at, ...last },
      success: reached,
    });

  const age =
    success === null ? Infinity : (now.getTime() - Date.parse(success.at)) / 1000;
  if (age < POSTPONED_AT_MOST_SECONDS && (await input.busy?.())) {
    const said = 'a heavy run holds this machine; the next try copies';
    await remember({ outcome: 'postponed', code: null, said });
    return {
      schema: 'work-backup-saved/v1',
      outcome: 'postponed',
      store: input.setting.store,
      snapshot: null,
      copied: { folders: 0, files: 0, bytes: 0 },
      added: { files: 0, bytes: 0 },
      removed: [],
      storeBytes: null,
      freeBytes: null,
      leftOut: [],
      unread: [],
      said,
    };
  }
  try {
    return await withRunScratch({ prefix: 'devkit-work-backup' }, async ({ root }) => {
      const { saved, entry } = await save(input, root, now);
      if (saved.outcome === 'incomplete' || entry === null) {
        await remember({
          outcome: 'incomplete',
          code: 'work-backup-incomplete',
          said: `${saved.unread.length} files or folders could not be read, the first is ${saved.unread[0]?.path}: ${saved.unread[0]?.why}`,
        });
        return saved;
      }
      await markSuccess(input, root, {
        at,
        snapshot: entry.id,
        usedBytes: saved.storeBytes ?? 0,
        freeBytes: saved.freeBytes ?? 0,
      });
      await remember(
        {
          outcome: saved.outcome === 'saved' ? 'saved' : 'unchanged',
          code: null,
          said: null,
        },
        { at, snapshot: entry.id, awake: await awake() },
      );
      return saved;
    });
  } catch (error) {
    await remember({
      outcome: 'failed',
      code: error instanceof WorkBackupRefusal ? error.code : null,
      said: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}
