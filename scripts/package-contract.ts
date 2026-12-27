import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  type WorkspacePackage,
  WorkspacePackageSchema,
} from '../packages/sdk/src/packed-package.ts';

/** Workspace layout is the packer's concern; the packed contract is the package's. */
export async function discoverWorkspacePackages(
  root: string,
): Promise<Array<{ directory: string; metadata: WorkspacePackage }>> {
  const files: string[] = [];
  const glob = new Bun.Glob('packages/*/package.json');
  for await (const file of glob.scan({ cwd: root, absolute: true, onlyFiles: true })) {
    files.push(file);
  }
  return Promise.all(
    files.sort().map(async (file) => ({
      directory: path.dirname(file),
      metadata: WorkspacePackageSchema.parse(JSON.parse(await readFile(file, 'utf8'))),
    })),
  );
}
