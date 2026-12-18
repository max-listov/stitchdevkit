import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { sha256Hex } from '../../src/canonical-json.ts';
import {
  RAW_ARTIFACT_DIRECTORY,
  RawArtifactRegistrySchema,
} from './registered-raw-artifact-contract.ts';
import { RepositoryRelativePathSchema } from './repository-content-contract.ts';

const RAW_ARTIFACT_RELATIVE_PATTERN = /^[a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9-]*)?\.md$/;

async function regularRepositoryFile(root: string, file: string): Promise<void> {
  let absolute = root;
  const parts = file.split('/');
  for (const [index, part] of parts.entries()) {
    absolute = path.join(absolute, part);
    const info = await lstat(absolute);
    if (
      info.isSymbolicLink() ||
      (index < parts.length - 1 ? !info.isDirectory() : !info.isFile())
    )
      throw new Error(`raw-artifact-file-not-regular: ${file}`);
  }
}

/** Declared records are validated even when their files are outside the scanned roots. */
export async function readRegisteredRawArtifacts(input: {
  root: string;
  registryFile?: string;
  documentationRoots: readonly string[];
  backlogRoots: readonly string[];
}): Promise<{ files: ReadonlyMap<string, Buffer>; ignoredRoots: readonly string[] }> {
  const files = new Map<string, Buffer>();
  if (input.registryFile === undefined) return { files, ignoredRoots: [] };
  const registryFile = RepositoryRelativePathSchema.parse(input.registryFile);
  const registry = await (async () => {
    try {
      await regularRepositoryFile(input.root, registryFile);
      return RawArtifactRegistrySchema.parse(
        JSON.parse(await readFile(path.join(input.root, registryFile), 'utf8')),
      );
    } catch (cause) {
      throw new Error(
        `raw-artifact-registry-invalid: ${registryFile}: ${cause instanceof Error ? cause.message : String(cause)}`,
        { cause },
      );
    }
  })();
  for (const entry of registry.files ?? []) {
    if (files.has(entry.path)) throw new Error(`raw-artifact-duplicate: ${entry.path}`);
    const inSources = input.documentationRoots.some((root) => {
      const relative = path.posix.relative(
        path.posix.join(root, RAW_ARTIFACT_DIRECTORY),
        entry.path,
      );
      return RAW_ARTIFACT_RELATIVE_PATTERN.test(relative);
    });
    if (
      !inSources ||
      input.backlogRoots.some((root) => entry.path.startsWith(`${root}/`))
    )
      throw new Error(`raw-artifact-scope-refused: ${entry.path}`);
    await regularRepositoryFile(input.root, entry.path);
    const bytes = await readFile(path.join(input.root, entry.path));
    if (sha256Hex(bytes) !== entry.sha256)
      throw new Error(`raw-artifact-digest-mismatch: ${entry.path}`);
    files.set(entry.path, bytes);
  }
  return { files, ignoredRoots: registry.roots ?? [] };
}
