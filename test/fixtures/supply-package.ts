import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { declaredPackageImports } from '../../packages/sdk/src/package-declared-imports.ts';
import {
  PACKAGE_IMPORT_INVENTORY,
  PACKED_UPDATER_BIN,
} from '../../packages/sdk/src/package-supply-contract.ts';
import {
  AuthorPackageSchema,
  packedPackageMetadata,
} from '../../packages/sdk/src/packed-package-metadata.ts';

const DEFAULT_UPDATER = '#!/usr/bin/env bun\nconsole.log("synthetic supply updater");\n';

/**
 * A current-supply package as the packer writes it, small enough for a protocol test: the
 * packer's own manifest function, an executable updater beside it, and the import inventory its
 * JavaScript really has. `files` are the package's modules, relative to its root.
 */
export async function writeSupplyPackage(input: {
  directory: string;
  version: string;
  dependencies?: Record<string, string>;
  files?: Record<string, string>;
  updater?: string;
}): Promise<void> {
  const files = input.files ?? { 'index.js': 'export {};\n' };
  for (const [relative, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(input.directory, relative)), { recursive: true });
    await writeFile(path.join(input.directory, relative), text);
  }
  const updater = path.join(input.directory, PACKED_UPDATER_BIN);
  await mkdir(path.dirname(updater), { recursive: true });
  await writeFile(updater, input.updater ?? DEFAULT_UPDATER);
  await chmod(updater, 0o755);
  const manifest = packedPackageMetadata(
    AuthorPackageSchema.parse({
      name: 'stitchdevkit',
      version: input.version,
      type: 'module',
      files: [
        ...new Set(['lib', ...Object.keys(files).map((file) => file.split('/')[0])]),
      ],
      exports: { '.': './index.js' },
      bin: { devkit: PACKED_UPDATER_BIN },
      entrypoints: { update: PACKED_UPDATER_BIN },
      ...(input.dependencies ? { dependencies: input.dependencies } : {}),
    }),
  );
  await writeFile(
    path.join(input.directory, PACKAGE_IMPORT_INVENTORY),
    `${JSON.stringify(await declaredPackageImports(input.directory, manifest), null, 2)}\n`,
  );
  await writeFile(
    path.join(input.directory, 'package.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
}
