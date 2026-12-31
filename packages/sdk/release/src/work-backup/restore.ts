import {
  chmod,
  constants,
  copyFile,
  mkdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { fileSha256 } from '../../../src/file-sha256.ts';
import { readdirOrNull } from '../../../src/fs-presence.ts';
import { withRunScratch } from '../../../src/run-scratch.ts';
import { requireTools } from './commands.ts';
import {
  type CopiedFolder,
  type DevkitBackupOutput,
  type WorkBackupIndex,
  WorkBackupSnapshotSchema,
} from './contract.ts';
import { WorkBackupRefusal } from './refusal.ts';
import { readIndex } from './repository.ts';
import { openFolder, openJson } from './seal.ts';
import { openStore, packFile, snapshotFile } from './store.ts';

type Restored = Extract<DevkitBackupOutput, { schema: 'work-backup-restored/v1' }>;

/** Beside the restored folders: what Git needs to take them back, one folder for each. */
const REPOSITORIES_FOLDER = '.work-backup';

export interface RestoreInput {
  readonly store: string;
  readonly key: string;
  readonly into: string;
  /** The id of a snapshot; the newest one without it. */
  readonly snapshot?: string | undefined;
  /** One folder of the copy, with what lies in it. */
  readonly folder?: string | undefined;
  readonly ssh?: string | undefined;
}

export async function openedIndex(
  input: Pick<RestoreInput, 'store' | 'key' | 'ssh'>,
  scratch: string,
) {
  requireTools(['zstd', 'age', 'tar']);
  const store = openStore(input.store, input.ssh);
  const setting = { key: input.key, quotaGb: 0, keepFreeGb: 0 };
  const index = await readIndex({ store, setting, scratch });
  if (index === null || index.snapshots.length === 0)
    throw new WorkBackupRefusal(
      'work-backup-snapshot-unknown',
      `${input.store} holds no snapshot`,
    );
  return { store, index };
}

function entryOf(index: WorkBackupIndex, wanted: string | undefined) {
  const entry =
    wanted === undefined
      ? index.snapshots.at(-1)
      : index.snapshots.find(({ id }) => id === wanted);
  if (entry === undefined)
    throw new WorkBackupRefusal(
      'work-backup-snapshot-unknown',
      `there is no snapshot ${wanted}; \`devkit backup list\` names them`,
    );
  return entry;
}

const isWithin = (name: string, folder: string): boolean =>
  name === folder || name.startsWith(`${folder}/`);

/**
 * Write a snapshot into an empty folder and compare every file with the digest it was copied under. The projects of
 * the machine are not touched: taking the files back into a repository is a step of the person or agent.
 */
export async function restoreSnapshot(input: RestoreInput): Promise<Restored> {
  const into = path.resolve(input.into);
  if (((await readdirOrNull(into)) ?? []).length > 0)
    throw new WorkBackupRefusal(
      'work-backup-into-not-empty',
      `${into} holds files already; name an empty folder`,
    );
  return await withRunScratch({ prefix: 'devkit-work-restore' }, async ({ root }) => {
    const { store, index } = await openedIndex(input, root);
    const entry = entryOf(index, input.snapshot);
    const sealed = path.join(root, 'snapshot');
    if (!(await store.fetch(snapshotFile(entry.id), sealed)))
      throw new WorkBackupRefusal(
        'work-backup-store-damaged',
        `${input.store} names the snapshot ${entry.id} and does not hold it`,
      );
    const snapshot = await openJson(sealed, input.key, WorkBackupSnapshotSchema);
    const folders = snapshot.folders.filter(
      ({ name }) => input.folder === undefined || isWithin(name, input.folder),
    );
    if (folders.length === 0)
      throw new WorkBackupRefusal(
        'work-backup-folder-unknown',
        `the snapshot ${entry.id} holds no ${input.folder ?? 'folder'}`,
      );
    const wanted = new Set(
      folders.flatMap((folder) => [
        ...folder.files.flatMap((file) => (file.kind === 'file' ? [file.sha256] : [])),
        ...(folder.repository?.commits ? [folder.repository.commits.sha256] : []),
      ]),
    );
    const packs = new Set<string>();
    for (const digest of wanted) {
      const pack = index.contents[digest];
      if (pack === undefined)
        throw new WorkBackupRefusal(
          'work-backup-store-damaged',
          `the store holds no pack with the contents ${digest}`,
        );
      packs.add(pack);
    }
    for (const id of packs) {
      const file = path.join(root, 'pack');
      if (!(await store.fetch(packFile(id), file)))
        throw new WorkBackupRefusal(
          'work-backup-store-damaged',
          `the pack ${id} is not in the store`,
        );
      await openFolder({ file, key: input.key, into: root });
      await rm(file);
    }

    const content = async (sha256: string, to: string): Promise<void> => {
      await mkdir(path.dirname(to), { recursive: true, mode: 0o700 });
      /* Never over a file that is there, nor through a link the snapshot itself has just made. */
      await copyFile(
        path.join(root, 'contents', sha256),
        to,
        constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE,
      );
      if ((await fileSha256(to)) !== sha256)
        throw new WorkBackupRefusal(
          'work-backup-store-damaged',
          `${to} is not what was copied: its digest is not ${sha256}`,
        );
    };

    await mkdir(into, { recursive: true, mode: 0o700 });
    const links: { to: string; target: string }[] = [];
    let files = 0;
    let bytes = 0;
    const writeRepository = async (folder: CopiedFolder): Promise<void> => {
      if (folder.repository === null) return;
      const beside = path.join(into, REPOSITORIES_FOLDER, folder.name);
      await mkdir(beside, { recursive: true, mode: 0o700 });
      const { commits, ...repository } = folder.repository;
      await writeFile(
        path.join(beside, 'repository.json'),
        `${JSON.stringify({ snapshot: snapshot.id, at: snapshot.at, ...repository }, null, 2)}\n`,
        { mode: 0o600 },
      );
      if (commits !== null)
        await content(commits.sha256, path.join(beside, 'commits.bundle'));
    };
    for (const folder of folders) {
      await writeRepository(folder);
      for (const file of folder.files) {
        const to = path.join(into, folder.name, file.path);
        files += 1;
        if (file.kind === 'link') {
          links.push({ to, target: file.target });
          continue;
        }
        await content(file.sha256, to);
        await chmod(to, file.mode);
        bytes += file.bytes;
      }
    }
    /* Links last, so that no file is written through one. */
    for (const { to, target } of links) {
      await mkdir(path.dirname(to), { recursive: true, mode: 0o700 });
      await symlink(target, to);
    }
    return {
      schema: 'work-backup-restored/v1',
      snapshot: snapshot.id,
      at: snapshot.at,
      into,
      copied: { folders: folders.length, files, bytes },
      withCommits: folders
        .filter((folder) => folder.repository?.commits)
        .map(({ name }) => name),
    };
  });
}
