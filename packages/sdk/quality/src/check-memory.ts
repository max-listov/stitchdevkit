import { createHash } from 'node:crypto';
import {
  type BigIntStats,
  lstatSync,
  readdirSync,
  readFileSync,
  statSync,
} from 'node:fs';
import { chmod, mkdir, readdir, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { readBoundedRegularBytes } from '../../src/bounded-file.ts';
import { runFolder } from '../../src/devkit-folders.ts';
import { isMissing, orNullWhenAbsent } from '../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../src/json-text.ts';
import type { ProcessEnvironment } from './cli-context.ts';
import {
  digestOf,
  isSameTree,
  readTreeFiles,
  type TreeFiles,
  type TreePart,
} from './tree-files.ts';

/*
 * What a check found, kept for the next one.
 *
 * An answer is kept under everything it was made from: the bytes of the files, the code of DevKit that judged
 * them, the installed packages and whatever else the step names. It is given back only when none of that is
 * another, so the check says what it would say with an empty memory. The memory belongs to an account and lies
 * in its cache folder: a gate gives its stages a home of their own, and a gate therefore remembers nothing.
 */

const MEMORY_BYTES = 64 * 1024 * 1024;
const KEPT_MS = 30 * 24 * 60 * 60 * 1_000;
/** Answers of one step: a few branches somebody goes between. */
const KEPT_ANSWERS = 8;
/** Ways of judging a file by itself: a rule that changed starts an empty one. */
const KEPT_WAYS = 2;
/** Texts of one path. */
const KEPT_TEXTS = 4;

const AnswersSchema = z.object({
  schema: z.literal('check-answers/v1'),
  answers: z.array(z.object({ key: z.string(), at: z.string(), value: z.unknown() })),
});
const CleanFilesSchema = z.object({
  schema: z.literal('check-clean-files/v1'),
  ways: z.array(
    z.object({ key: z.string(), files: z.record(z.string(), z.array(z.string())) }),
  ),
});

/** Which program judges: its code, whole. A build of the working tree carries the number of a release. */
function codeDigest(): string {
  if (import.meta.url.includes('$bunfs')) {
    const { size, mtimeNs, ino } = statSync(process.execPath, { bigint: true });
    return digestOf('program', String(size), String(mtimeNs), String(ino));
  }
  const root = path.resolve(import.meta.dir, '../..');
  const hash = createHash('sha256').update(Bun.version);
  const add = (file: string) =>
    hash.update(`\0${file}\0`).update(readFileSync(path.join(root, file)));
  add('package.json');
  for (const folder of ['src', 'quality/src', 'quality/configs', 'quality/plugins'])
    for (const entry of readdirSync(path.join(root, folder), {
      recursive: true,
      withFileTypes: true,
    })
      .filter((item) => item.isFile())
      .map((item) => path.relative(root, path.join(item.parentPath, item.name)))
      .sort())
      add(entry);
  return hash.digest('hex').slice(0, 32);
}

const changedAt = (file: string): string => {
  let stats: BigIntStats;
  try {
    stats = lstatSync(file, { bigint: true });
  } catch (error) {
    if (isMissing(error)) return 'none';
    throw error;
  }
  return `${stats.ino}.${stats.ctimeNs}`;
};

/** Which packages are installed: an installation replaces the entries of these folders. */
function installedDigest(root: string, tree: TreeFiles): string {
  const parts: string[] = [];
  for (const file of tree.files.keys()) {
    if (path.basename(file) !== 'package.json') continue;
    const modules = path.join(root, path.dirname(file), 'node_modules');
    const own = changedAt(modules);
    parts.push(`${file} ${own}`);
    if (own === 'none') continue;
    for (const name of readdirSync(modules).sort())
      if (name.startsWith('@') || name === '.bin')
        parts.push(`${name} ${changedAt(path.join(modules, name))}`);
  }
  return digestOf(...parts);
}

export class CheckMemory {
  /** The files each step keeps are of this account alone. */
  readonly #folder: string;
  readonly #code: string;
  readonly #parts = new Map<TreePart, Promise<TreeFiles | null>>();

  private constructor(
    readonly root: string,
    folder: string,
    readonly tree: TreeFiles,
    /** The installed packages, for a step that reads them. */
    readonly installed: string,
    code: string,
  ) {
    this.#folder = folder;
    this.#code = code;
  }

  /** The memory of a repository, or `null` where its files cannot be told or nothing can be kept. */
  static async open(input: {
    root: string;
    repository: string;
    environment: ProcessEnvironment;
    /** The code that judges, in one word. */
    code?: string;
  }): Promise<CheckMemory | null> {
    const root = path.resolve(input.root);
    const tree = await readTreeFiles(root, 'tree');
    if (tree === null) return null;
    const all = path.join(runFolder('cache', input.environment), 'quality-check');
    const folder = path.join(all, digestOf(input.repository));
    try {
      await mkdir(folder, { recursive: true, mode: 0o700 });
      await chmod(folder, 0o700);
      const { uid } = await stat(folder);
      if (process.getuid !== undefined && uid !== process.getuid()) return null;
    } catch {
      // tolerates: a cache folder that cannot be made remembers nothing, and every file is checked.
      return null;
    }
    return new CheckMemory(
      root,
      folder,
      tree,
      installedDigest(root, tree),
      input.code ?? codeDigest(),
    );
  }

  /** The files Git ignores, read once, for a step that reads those too. */
  part(part: Exclude<TreePart, 'tree'>): Promise<TreeFiles | null> {
    const read = this.#parts.get(part) ?? readTreeFiles(this.root, part);
    this.#parts.set(part, read);
    return read;
  }

  /**
   * Everything a step may read that follows imports and configurations: the tree, the installed packages, and what
   * was generated beside them. `null` when it cannot be told.
   */
  async everything(): Promise<string[] | null> {
    const generated = await this.part('generated');
    return generated && [this.tree.digest, this.installed, generated.digest];
  }

  #key(parts: readonly string[]): string {
    return digestOf(this.#code, ...parts);
  }

  async #read<T>(name: string, schema: z.ZodType<T>): Promise<T | null> {
    // tolerates: a memory that cannot be read is an empty one.
    const bytes = await readBoundedRegularBytes(
      path.join(this.#folder, name),
      MEMORY_BYTES,
    ).catch(() => null);
    if (bytes === null) return null;
    const read = schema.safeParse(parseJsonOrNull(new TextDecoder().decode(bytes)));
    return read.success ? read.data : null;
  }

  async #write(name: string, value: unknown): Promise<void> {
    try {
      await writeFileAtomic(path.join(this.#folder, name), JSON.stringify(value), {
        mode: 0o600,
        durability: 'none',
      });
      await this.#sweep();
    } catch {
      // tolerates: a memory that cannot be written; the next check reads every file again.
    }
  }

  /** Repositories nobody checked for a month. */
  async #sweep(): Promise<void> {
    const all = path.dirname(this.#folder);
    for (const name of await readdir(all)) {
      const folder = path.join(all, name);
      const stats = await orNullWhenAbsent(() => stat(folder));
      if (stats === null || Date.now() - stats.mtimeMs < KEPT_MS) continue;
      for (const file of await readdir(folder)) await unlink(path.join(folder, file));
    }
  }

  /** Whether the files a step read are still those the memory knows them by. */
  async isUnchanged(beside?: Exclude<TreePart, 'tree'>): Promise<boolean> {
    if (!(await isSameTree(this.root, 'tree', this.tree))) return false;
    if (beside === undefined) return true;
    const files = await this.part(beside);
    return files !== null && (await isSameTree(this.root, beside, files));
  }

  /** What `step` answered to the same question, and when. */
  async answer<T>(
    step: string,
    question: readonly string[],
    schema: z.ZodType<T>,
  ): Promise<{ at: string; value: T } | null> {
    const key = this.#key(question);
    const kept = (await this.#read(`${step}.answers.json`, AnswersSchema))?.answers.find(
      (one) => one.key === key,
    );
    const value = schema.safeParse(kept?.value);
    return kept !== undefined && value.success
      ? { at: kept.at, value: value.data }
      : null;
  }

  async keepAnswer(
    step: string,
    question: readonly string[],
    value: unknown,
  ): Promise<void> {
    const name = `${step}.answers.json`;
    const key = this.#key(question);
    const earlier = (await this.#read(name, AnswersSchema))?.answers ?? [];
    await this.#write(name, {
      schema: 'check-answers/v1',
      answers: [
        { key, at: new Date().toISOString(), value },
        ...earlier.filter((one) => one.key !== key),
      ].slice(0, KEPT_ANSWERS),
    } satisfies z.infer<typeof AnswersSchema>);
  }

  /** The files `step` found nothing in, judged this way, by path and content. */
  async cleanFiles(
    step: string,
    way: readonly string[],
  ): Promise<(file: string, content: string) => boolean> {
    const key = this.#key(way);
    const kept = (await this.#read(`${step}.clean.json`, CleanFilesSchema))?.ways.find(
      (one) => one.key === key,
    );
    const files = new Map(Object.entries(kept?.files ?? {}));
    return (file, content) => files.get(file)?.includes(content) ?? false;
  }

  async keepCleanFiles(
    step: string,
    way: readonly string[],
    clean: Iterable<readonly [string, string]>,
  ): Promise<void> {
    const name = `${step}.clean.json`;
    const key = this.#key(way);
    const ways = (await this.#read(name, CleanFilesSchema))?.ways ?? [];
    const files = new Map(
      Object.entries(ways.find((one) => one.key === key)?.files ?? {}),
    );
    for (const [file, content] of clean)
      files.set(
        file,
        [content, ...(files.get(file) ?? []).filter((one) => one !== content)].slice(
          0,
          KEPT_TEXTS,
        ),
      );
    await this.#write(name, {
      schema: 'check-clean-files/v1',
      ways: [
        { key, files: Object.fromEntries(files) },
        ...ways.filter((one) => one.key !== key),
      ].slice(0, KEPT_WAYS),
    } satisfies z.infer<typeof CleanFilesSchema>);
  }
}
