import path from 'node:path';
import { z } from 'zod';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../src/wire-primitives.ts';

/** Where the copies lie: a folder of this machine, or `<ssh alias>:<folder>` of another one. */
const WorkBackupStoreSchema = z
  .string()
  .regex(
    /^(?:[A-Za-z0-9][A-Za-z0-9._@-]*:)?\/[^\0\n]*[^\0\n/]$/,
    'must be /folder, or <ssh alias>:/folder',
  );

/** The setting `work-backup` of a node. */
export const WorkBackupSettingSchema = z.strictObject({
  store: WorkBackupStoreSchema,
  /** The file with the age identity that opens the copies; its public half closes them. */
  key: AbsolutePathSchema,
  /** How much the store may hold. */
  quotaGb: z.number().positive().max(10_000).default(6),
  /** What stays free on the disk of the store. */
  keepFreeGb: z.number().nonnegative().max(10_000).default(10),
  /** How much of one repository or folder is taken; its largest files beyond that are left out and named. */
  folderGb: z.number().positive().max(1_000).default(2),
});
export type WorkBackupSetting = z.output<typeof WorkBackupSettingSchema>;

/** A path inside a folder of the copy. A copy is opened by a key, and still never writes outside its folder. */
const InnerPathSchema = z
  .string()
  .min(1)
  .refine(
    (value) =>
      !path.isAbsolute(value) &&
      !value.includes('\0') &&
      value.split('/').every((part) => part !== '' && part !== '.' && part !== '..'),
    'must be a path inside the folder',
  );

const SnapshotIdSchema = z.string().regex(/^\d{8}T\d{9}Z$/);

const CopiedFileSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('file'),
    path: InnerPathSchema,
    mode: z.number().int().min(0).max(0o777),
    bytes: z.number().int().nonnegative(),
    sha256: Sha256HexSchema,
  }),
  z.strictObject({ kind: z.literal('link'), path: InnerPathSchema, target: z.string() }),
]);
export type CopiedFile = z.infer<typeof CopiedFileSchema>;

/** Where a repository stood, so that the copied files find their commit again. */
const RepositoryStateSchema = z.strictObject({
  remote: z.string().nullable(),
  branch: z.string().nullable(),
  head: GitShaSchema.nullable(),
  /** What the working tree no longer has of `head`. */
  deleted: z.array(InnerPathSchema),
  /** The Git bundle with the commits and stashes no remote has; `null` when there is none. */
  commits: z
    .strictObject({ sha256: Sha256HexSchema, bytes: z.number().int().positive() })
    .nullable(),
  stashes: z.array(GitShaSchema),
});

export const CopiedFolderSchema = z.strictObject({
  /** The path under the folder of the projects; `.` for the files that lie in it directly. */
  name: z.union([z.literal('.'), InnerPathSchema]),
  repository: RepositoryStateSchema.nullable(),
  files: z.array(CopiedFileSchema),
});
export type CopiedFolder = z.infer<typeof CopiedFolderSchema>;

/** What a copy does not hold, and why: every line here is said, none is an error. */
export const LeftOutSchema = z.strictObject({
  path: z.string().min(1),
  why: z.enum(['secret', 'too-large', 'by-setting', 'special-file']),
  detail: z.string().min(1),
});
export type LeftOut = z.infer<typeof LeftOutSchema>;

/** What should be in the copy and could not be read. */
export const UnreadSchema = z.strictObject({
  path: z.string().min(1),
  why: z.string().min(1),
});
export type Unread = z.infer<typeof UnreadSchema>;

export const WorkBackupSnapshotSchema = z.strictObject({
  schema: z.literal('work-backup-snapshot/v1'),
  id: SnapshotIdSchema,
  at: UtcInstantSchema,
  machine: z.string().min(1),
  root: AbsolutePathSchema,
  folders: z.array(CopiedFolderSchema),
  leftOut: z.array(LeftOutSchema),
  unread: z.array(UnreadSchema),
});
export type WorkBackupSnapshot = z.infer<typeof WorkBackupSnapshotSchema>;

/** The contents a store holds and the pack each lies in; the only file that is written over. */
export const WorkBackupIndexSchema = z.strictObject({
  schema: z.literal('work-backup-index/v1'),
  snapshots: z.array(
    z.strictObject({
      id: SnapshotIdSchema,
      at: UtcInstantSchema,
      /** The digest of what was copied, so that an unchanged hour adds nothing. */
      content: Sha256HexSchema,
      whole: z.boolean(),
      packs: z.array(SnapshotIdSchema),
    }),
  ),
  contents: z.record(Sha256HexSchema, SnapshotIdSchema),
});
export type WorkBackupIndex = z.infer<typeof WorkBackupIndexSchema>;

/** `last-success` in the store, in the open: its age is what an observer on that machine watches. */
export const WorkBackupMarkSchema = z.strictObject({
  schema: z.literal('work-backup-mark/v1'),
  at: UtcInstantSchema,
  snapshot: SnapshotIdSchema,
  storeBytes: z.number().int().nonnegative(),
  freeBytes: z.number().int().nonnegative(),
});

/** What the last try on this machine came to. */
export const WorkBackupStatusSchema = z.strictObject({
  schema: z.literal('work-backup-status/v1'),
  store: z.string(),
  last: z.strictObject({
    at: UtcInstantSchema,
    outcome: z.enum(['saved', 'unchanged', 'incomplete', 'postponed', 'failed']),
    code: z.string().nullable(),
    said: z.string().nullable(),
  }),
  success: z
    .strictObject({
      at: UtcInstantSchema,
      snapshot: SnapshotIdSchema,
      /** The clock that stands still while the machine sleeps, in seconds since it started. */
      awake: z.number().nonnegative(),
    })
    .nullable(),
});
export type WorkBackupStatus = z.infer<typeof WorkBackupStatusSchema>;

const CountsSchema = z.strictObject({
  folders: z.number().int().nonnegative(),
  files: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
});

export const DevkitBackupOutputSchema = z.discriminatedUnion('schema', [
  z.strictObject({
    schema: z.literal('work-backup-saved/v1'),
    outcome: z.enum(['saved', 'unchanged', 'incomplete', 'postponed', 'planned']),
    store: z.string(),
    snapshot: SnapshotIdSchema.nullable(),
    copied: CountsSchema,
    /** What this copy added to the store. */
    added: z.strictObject({
      files: z.number().int().nonnegative(),
      bytes: z.number().int().nonnegative(),
    }),
    removed: z.array(SnapshotIdSchema),
    storeBytes: z.number().int().nonnegative().nullable(),
    freeBytes: z.number().int().nonnegative().nullable(),
    leftOut: z.array(LeftOutSchema),
    unread: z.array(UnreadSchema),
    said: z.string().nullable(),
  }),
  z.strictObject({
    schema: z.literal('work-backup-restored/v1'),
    snapshot: SnapshotIdSchema,
    at: UtcInstantSchema,
    into: z.string(),
    copied: CountsSchema,
    withCommits: z.array(z.string()),
  }),
  z.strictObject({
    schema: z.literal('work-backup-pruned/v1'),
    removed: z.array(SnapshotIdSchema),
    kept: z.number().int().nonnegative(),
    storeBytes: z.number().int().nonnegative(),
    freeBytes: z.number().int().nonnegative(),
  }),
  z.strictObject({
    schema: z.literal('work-backup-check/v1'),
    ok: z.boolean(),
    /** The hours this machine was awake since the last whole copy. */
    value: z.number().nonnegative().nullable(),
    /** One short line without a path: an observer sends it to other machines. */
    message: z.string().max(160),
    /** What the last try said when it did not end well. It may name a file. */
    lastTry: z.string().nullable(),
    lastSuccess: UtcInstantSchema.nullable(),
    hours: z.number().nonnegative().nullable(),
    awakeHours: z.number().nonnegative().nullable(),
  }),
  z.strictObject({
    schema: z.literal('work-backup-watch/v1'),
    /** For the observer of the machine that holds the store. */
    store: z.record(z.string(), z.unknown()),
    /** For the observer of this machine. */
    machine: z.record(z.string(), z.unknown()),
  }),
  z.strictObject({
    schema: z.literal('work-backup-list/v1'),
    store: z.string(),
    snapshots: z.array(
      z.strictObject({ id: SnapshotIdSchema, at: UtcInstantSchema, whole: z.boolean() }),
    ),
  }),
]);
export type DevkitBackupOutput = z.infer<typeof DevkitBackupOutputSchema>;
