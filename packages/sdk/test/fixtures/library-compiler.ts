import { mkdir, symlink } from 'node:fs/promises';
import path from 'node:path';

/**
 * A library is compiled with the compiler its own tree installs (`emitLibrary` resolves
 * `typescript` and `@types/bun` from the package root), so a fixture package written under a
 * temporary root is given this repository's two as `<directory>/node_modules`, which the
 * resolution from any package below `directory` reaches.
 */
export async function linkLibraryCompiler(directory: string): Promise<void> {
  for (const name of ['typescript', '@types/bun']) {
    const installed = path.dirname(
      Bun.resolveSync(`${name}/package.json`, import.meta.dir),
    );
    const link = path.join(directory, 'node_modules', name);
    await mkdir(path.dirname(link), { recursive: true });
    await symlink(installed, link, 'dir');
  }
}
