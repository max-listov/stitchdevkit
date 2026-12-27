import { chmod, copyFile, lstat, mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import { forEachLibraryFile, libraryTreeFiles } from './package-library-files.ts';

async function assertLibrarySource(source: string, ancestor = false): Promise<void> {
  const entry = await lstat(source);
  if (!entry.isDirectory() && (ancestor || !entry.isFile()))
    throw new Error(`library-source-unsafe-entry: ${source}`);
}

/** Names never staged from a declared directory, wherever they are in it. */
const UNSTAGED_NAMES: ReadonlySet<string> = new Set(['node_modules', '.git']);

interface StagedCopy {
  source: string;
  destination: string;
}

/**
 * The regular files below a declared directory, with where each one is staged; the directories on
 * the way are added to `directories`. Anything that is neither is refused, as a link out of the
 * package would otherwise carry what the link names.
 */
async function declaredFiles(
  source: string,
  destination: string,
  directories: Set<string>,
): Promise<StagedCopy[]> {
  directories.add(destination);
  const found: StagedCopy[] = [];
  for (const entry of await readdir(source, { withFileTypes: true })) {
    if (UNSTAGED_NAMES.has(entry.name)) continue;
    const from = path.join(source, entry.name);
    const to = path.join(destination, entry.name);
    if (entry.isDirectory()) found.push(...(await declaredFiles(from, to, directories)));
    else if (entry.isFile()) found.push({ source: from, destination: to });
    else throw new Error(`library-source-unsafe-entry: ${from}`);
  }
  return found;
}

/** Packing reads declared library inputs, never the author's transient build or test files. */
export async function stageLibrarySource(input: {
  packageRoot: string;
  staged: string;
  files: readonly string[];
}): Promise<void> {
  const root = path.resolve(input.packageRoot);
  await assertLibrarySource(root, true);
  const automatic = (await readdir(root)).filter((name) =>
    /^(?:readme|licen[cs]e|copying|notice)(?:[._-]|$)/i.test(name),
  );
  const files = [...new Set(['package.json', ...input.files, ...automatic])];
  const paths = files.map((file) => {
    const source = path.resolve(root, file);
    const relative = path.relative(root, source);
    if (
      !relative ||
      relative === '..' ||
      path.isAbsolute(file) ||
      relative.startsWith(`..${path.sep}`)
    )
      throw new Error(`library-source-path-outside-package: ${file}`);
    return { source, destination: path.join(input.staged, relative) };
  });
  for (const { source } of paths) {
    let current = root;
    for (const component of path.relative(root, source).split(path.sep)) {
      current = path.join(current, component);
      await assertLibrarySource(current, current !== source);
    }
  }
  const directories = new Set([input.staged]);
  const copies: StagedCopy[] = [];
  for (const declared of paths) {
    if (UNSTAGED_NAMES.has(path.basename(declared.source))) continue;
    for (
      let parent = path.dirname(declared.destination);
      parent.startsWith(`${input.staged}${path.sep}`);
      parent = path.dirname(parent)
    )
      directories.add(parent);
    if ((await lstat(declared.source)).isDirectory())
      copies.push(
        ...(await declaredFiles(declared.source, declared.destination, directories)),
      );
    else copies.push(declared);
  }
  for (const directory of [...directories].sort())
    await mkdir(directory, { recursive: true });
  await forEachLibraryFile(copies, async ({ source, destination }) => {
    await copyFile(source, destination);
    await recordModeAsGitDoes(destination);
  });
  await forEachLibraryFile([...directories], (directory) => chmod(directory, 0o755));
}

/**
 * Give a staged file the mode Git records for it: executable or not, nothing else.
 *
 * A checkout edited from a shell with a private umask holds `rwx------` and `rw-------` files
 * that Git calls the same as `rwxr-xr-x` and `rw-r--r--`. Copied as they are, they reach the
 * archive unreadable to every other account, and the packed bin contract refuses a tree whose
 * commit is fine: measured on a checkout whose seven CLI sources were 0700, `doctor-cli.js`
 * failed `must be one executable regular file` outside the gate and passed inside it, where
 * the snapshot already writes 755 and 644. Every staged directory is 755 for the same reason.
 */
async function recordModeAsGitDoes(file: string): Promise<void> {
  const mode = (await lstat(file)).mode & 0o7777;
  const expected = mode & 0o111 ? 0o755 : 0o644;
  if (mode !== expected) await chmod(file, expected);
}

/** Generated files inherit the builder's umask and bundled files can carry a dependency's modes. */
export async function normalizeLibraryFileModes(staged: string): Promise<void> {
  await forEachLibraryFile(await libraryTreeFiles(staged), (file) =>
    recordModeAsGitDoes(path.join(staged, file)),
  );
}
