import path from 'node:path';
import { z } from 'zod';
import { commandText, runFiniteCommand } from '../../../src/command.ts';
import { readdirOrEmpty, readTextOrNull, statOrNull } from '../../../src/fs-presence.ts';
import { ReleaseRefusal } from '../contract/release-refusal.ts';
import { RELEASE_PASSPORT_FILE } from '../release/passport-read.ts';

/**
 * What expanding a short declaration reads of its repository: files by project-relative path, the
 * package manifests a workspace glob matches, and the paths a release ships. Read live where the
 * repository is; replayed from the snapshot the release runner carries on a node, which holds the
 * runner and not the repository.
 */
export interface AppTree {
  readonly root: string;
  /** A file's text, null when it is absent; any other failure to read it is thrown. */
  text(file: string): Promise<string | null>;
  /** The project-relative paths `pattern` matches, sorted. */
  glob(pattern: string): Promise<string[]>;
  /** The top-level paths a release ships when the declaration names none. */
  shippingPaths(): Promise<string[]>;
}

export const AppTreeSnapshotSchema = z.strictObject({
  schema: z.literal('app-tree/v1'),
  files: z.record(z.string(), z.string().nullable()),
  globs: z.record(z.string(), z.array(z.string())),
  shippingPaths: z.array(z.string()).optional(),
});
/** The answers an expansion got from its tree, which the release runner built from it carries. */
export type AppTreeSnapshot = z.infer<typeof AppTreeSnapshotSchema>;

export function liveAppTree(root: string): AppTree {
  return {
    root,
    text: (file) => readTextOrNull(path.join(root, file)),
    async glob(pattern) {
      const matched: string[] = [];
      for await (const file of new Bun.Glob(pattern).scan({ cwd: root }))
        matched.push(file);
      return matched.sort();
    },
    shippingPaths: () => deriveShippingPaths(root),
  };
}

/** A tree that answers as `tree` does and keeps every answer, for the runner to carry. */
export function recordingAppTree(
  tree: AppTree,
): AppTree & { snapshot(): AppTreeSnapshot } {
  const files = new Map<string, string | null>();
  const globs = new Map<string, string[]>();
  let shipping: string[] | undefined;
  return {
    root: tree.root,
    async text(file) {
      const text = await tree.text(file);
      files.set(file, text);
      return text;
    },
    async glob(pattern) {
      const matched = await tree.glob(pattern);
      globs.set(pattern, matched);
      return matched;
    },
    async shippingPaths() {
      shipping = await tree.shippingPaths();
      return shipping;
    },
    /* Sorted, so one tree gives one runner: the snapshot is part of its bytes. */
    snapshot: () => ({
      schema: 'app-tree/v1',
      files: Object.fromEntries([...files].sort(([a], [b]) => a.localeCompare(b))),
      globs: Object.fromEntries([...globs].sort(([a], [b]) => a.localeCompare(b))),
      ...(shipping !== undefined ? { shippingPaths: shipping } : {}),
    }),
  };
}

/**
 * The tree a snapshot recorded, rooted where the runner runs. A read the expansion did not make
 * when the runner was built is refused by name: the runner and the DevKit expanding it disagree.
 */
export function replayedAppTree(snapshot: AppTreeSnapshot, root: string): AppTree {
  const unrecorded = (what: string): ReleaseRefusal =>
    new ReleaseRefusal(
      'app-tree-unrecorded',
      `${what} was not read when this release runner was built from the repository, and the node holds only the runner; build the release again with the DevKit that runs it`,
    );
  return {
    root,
    async text(file) {
      if (!Object.hasOwn(snapshot.files, file)) throw unrecorded(file);
      return snapshot.files[file] ?? null;
    },
    async glob(pattern) {
      const matched = snapshot.globs[pattern];
      if (matched === undefined) throw unrecorded(`glob ${pattern}`);
      return [...matched];
    },
    async shippingPaths() {
      if (snapshot.shippingPaths === undefined) throw unrecorded('the shipping paths');
      return [...snapshot.shippingPaths];
    },
  };
}

const NON_SHIPPING_TOP_LEVEL = new Set([
  'docs',
  'node_modules',
  'CHANGELOG.md',
  'README.md',
  'LICENSE',
  'LICENSE.md',
  '.git',
  '.github',
  '.devkit',
  '.release-artifacts',
  '.gitignore',
  '.gitattributes',
  '.DS_Store',
]);

function isShippingTopLevel(entry: string): boolean {
  if (entry === '' || entry === '.' || entry === '..') return false;
  if (NON_SHIPPING_TOP_LEVEL.has(entry)) return false;
  if (entry.startsWith('.') && entry !== RELEASE_PASSPORT_FILE) return false;
  return true;
}

/**
 * Derives default `productRelease.unit.shippingPaths` as tracked top-level paths minus `docs`
 * and non-shipping metadata. Falls back to top-level directory entries outside a Git checkout.
 */
export async function deriveShippingPaths(projectRoot: string): Promise<string[]> {
  const gitEntry = await statOrNull(path.join(projectRoot, '.git'));
  if (gitEntry !== null) {
    let listed = null;
    try {
      listed = await runFiniteCommand({
        argv: ['git', 'ls-files', '--cached', '--others', '--exclude-standard', '-z'],
        cwd: projectRoot,
        environment: 'ambient',
        timeoutMs: 10_000,
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: 4_194_304 } },
      });
    } catch {
      // tolerates: git may be unavailable or the worktree unreadable; fall back to top-level directory scan.
      listed = null;
    }
    if (listed && listed.exitCode === 0) {
      const deleted = new Set<string>();
      try {
        const deletedResult = await runFiniteCommand({
          argv: ['git', 'ls-files', '--deleted', '-z'],
          cwd: projectRoot,
          environment: 'ambient',
          timeoutMs: 10_000,
          descendants: 'terminate-after-leader',
          output: { capture: { maxBytes: 4_194_304 } },
        });
        if (deletedResult.exitCode === 0) {
          for (const entry of commandText(deletedResult, 'stdout', { trim: false }).split(
            '\0',
          )) {
            if (entry.length > 0) deleted.add(entry);
          }
        }
      } catch {
        // tolerates: git deleted-file listing may fail on partial checkouts; keep tracked list intact.
      }
      const topLevels = [
        ...new Set(
          commandText(listed, 'stdout', { trim: false })
            .split('\0')
            .filter((file) => file.length > 0 && !deleted.has(file))
            .map((file) => file.split('/')[0] ?? '')
            .filter(isShippingTopLevel),
        ),
      ].sort();
      if (topLevels.length > 0) return topLevels;
    }
  }
  const entries = (await readdirOrEmpty(projectRoot)).filter(isShippingTopLevel).sort();
  return entries.length > 0 ? entries : ['package.json'];
}
