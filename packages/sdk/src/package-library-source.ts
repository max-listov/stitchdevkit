import { cp, lstat, mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';

async function assertLibrarySource(source: string, ancestor = false): Promise<void> {
  const entry = await lstat(source);
  if (!entry.isDirectory() && (ancestor || !entry.isFile()))
    throw new Error(`library-source-unsafe-entry: ${source}`);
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
  await mkdir(input.staged, { recursive: true });
  for (const { source, destination } of paths)
    await cp(source, destination, {
      recursive: true,
      filter: async (file) => {
        if (['node_modules', '.git'].includes(path.basename(file))) return false;
        await assertLibrarySource(file);
        return true;
      },
    });
}
