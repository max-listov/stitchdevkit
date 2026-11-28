import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { devkitPackageRoot } from '../../../src/package-root.ts';

/** The compiler of this workspace, which a fixture installs the way a project installs its own. */
export const WORKSPACE_TSC = path.resolve(
  devkitPackageRoot,
  '../..',
  'node_modules/.bin/tsc',
);

/**
 * What `check` owes a project with TypeScript under its scan roots: the compiler installed and a
 * `tsconfig.json` at the root that includes the files.
 */
export async function typecheckedBy(
  root: string,
  include: readonly string[],
): Promise<void> {
  await mkdir(path.join(root, 'node_modules/.bin'), { recursive: true });
  await symlink(WORKSPACE_TSC, path.join(root, 'node_modules/.bin/tsc'));
  await writeFile(
    path.join(root, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { noEmit: true, types: [] }, include }),
  );
}
