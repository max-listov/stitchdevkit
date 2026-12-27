import { copyFile, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { formatDevGenerationName } from '../../packages/sdk/release/src/node/update/dev-build.ts';
import { sha256Hex } from '../../packages/sdk/src/canonical-json.ts';
import {
  ambientEnvironmentWithoutInspector,
  commandText,
  requireExitZero,
  runFiniteCommand,
} from '../../packages/sdk/src/command.ts';
import { DEVKIT_PACKAGE_NAME } from '../../packages/sdk/src/package-identity.ts';
import { prepareLibraryPackage } from '../../packages/sdk/src/package-library.ts';
import { acquireRunScratch } from '../../packages/sdk/src/run-scratch.ts';
import { treePackages } from '../gate-tree-packages.ts';
import { OUTPUT_LIMIT } from './output-limit.ts';

export const REPOSITORY_ROOT = path.resolve(import.meta.dir, '../..');
export const PACK_TIMEOUT_MS = 120_000;
const CHECK_TIMEOUT_MS = 120_000;
export const SSH_TIMEOUT_MS = 300_000;
const SSH_HOST_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface PackedDevBuild {
  version: string;
  buildHash: string;
  generationName: string;
  tarballName: string;
  tarballPath: string;
  suiteRoot: string;
  /** Archives of the packages this checkout takes from their trees: a node cannot get them from npm. */
  treePackages?: readonly string[];
  release: () => Promise<void>;
}

/** Refuse unsafe SSH aliases (such as leading `-` option injection or whitespace). */
export function assertSafeSshHost(host: string): string {
  if (!SSH_HOST_PATTERN.test(host)) {
    throw new Error(`dev-delivery-invalid-ssh-host: ${host}`);
  }
  return host;
}

/** Pack the current working tree's `packages/sdk` into a dev tarball with a deterministic SHA-256 `buildHash`. */
export async function packWorkingTreeDevBuild(input: {
  repositoryRoot?: string;
  runCheck?: boolean;
}): Promise<PackedDevBuild> {
  const repositoryRoot = path.resolve(input.repositoryRoot ?? REPOSITORY_ROOT);
  if (input.runCheck !== false) {
    const checked = await runFiniteCommand({
      argv: ['bun', 'run', '--cwd', 'packages/sdk', 'check'],
      cwd: repositoryRoot,
      environment: ambientEnvironmentWithoutInspector(),
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: OUTPUT_LIMIT } },
      timeoutMs: CHECK_TIMEOUT_MS,
    });
    requireExitZero(checked, 'fast dev typecheck (packages/sdk check)');
  }
  const fromTrees = await treePackages(repositoryRoot);
  const scratch = await acquireRunScratch({ prefix: 'devkit-dev-build' });
  try {
    const prepared = await prepareLibraryPackage(
      path.join(repositoryRoot, 'packages/sdk'),
      DEVKIT_PACKAGE_NAME,
      { libraryCacheRoot: null, icon: 'tree' },
    );
    let tarballName: string;
    let version: string;
    try {
      /* A product that tries the build lists its license, as it does with the published package. */
      await copyFile(
        path.join(repositoryRoot, 'LICENSE'),
        path.join(prepared.root, 'LICENSE'),
      );
      const manifestFile = path.join(prepared.root, 'package.json');
      const manifest = z
        .looseObject({
          version: z.string().min(1),
          dependencies: z.record(z.string(), z.string()),
        })
        .parse(JSON.parse(await readFile(manifestFile, 'utf8')));
      version = manifest.version;
      /* A dev build works with the very build of a dependency it was proved with, and says so. */
      for (const { name, archiveVersion } of fromTrees)
        manifest.dependencies[name] = archiveVersion;
      if (fromTrees.length > 0)
        await writeFile(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
      const packed = await runFiniteCommand({
        argv: [
          'bun',
          'pm',
          'pack',
          '--destination',
          scratch.root,
          '--ignore-scripts',
          '--gzip-level',
          '1',
          '--quiet',
        ],
        cwd: prepared.root,
        environment: ambientEnvironmentWithoutInspector(),
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: OUTPUT_LIMIT } },
        timeoutMs: PACK_TIMEOUT_MS,
      });
      requireExitZero(packed, 'bun pm pack dev build');
      tarballName = path.basename(commandText(packed, 'stdout', { trim: true }));
    } finally {
      await prepared.release();
    }
    const tarballPath = path.join(scratch.root, tarballName);
    const bytes = new Uint8Array(await readFile(tarballPath));
    const buildHash = sha256Hex(bytes);
    return {
      version,
      buildHash,
      generationName: formatDevGenerationName(version, buildHash),
      tarballName,
      tarballPath,
      suiteRoot: scratch.root,
      treePackages: fromTrees.map(({ archivePath }) => archivePath),
      release: () => scratch.release(),
    };
  } catch (error) {
    await scratch.release();
    throw error;
  }
}
