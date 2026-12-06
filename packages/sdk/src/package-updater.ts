import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { darwinProgramNativePackaging } from './darwin-native-packaging.ts';
import { bundledDependencyNotices } from './package-notices.ts';
import { bundleInputs } from './package-runtime-helpers.ts';
import { PACKED_UPDATER_BIN } from './package-supply-contract.ts';

/** The packed updater is an executable regardless of how the source checkout recorded its mode. */
const PACKED_UPDATER_MODE = 0o755;
const UPDATER_SHEBANG = '#!/usr/bin/env -S bun --no-env-file\n';

/** Ensure the bundled updater always starts with the non-autoloading Bun shebang. */
export function normalizeUpdaterShebang(source: string): string {
  const newline = source.indexOf('\n');
  const withoutShebang =
    source.startsWith('#!') && newline >= 0 ? source.slice(newline + 1) : source;
  return `${UPDATER_SHEBANG}${withoutShebang}`;
}

/**
 * Delegation extracts one verified archive into an empty directory. Its executable
 * owns the complete dependency closure. All builder outputs stay under lib, covered
 * by the installed launcher's runtime digest and its two-level authority root. Returns the files
 * the bundle was built from.
 */
export async function buildPackedUpdater(input: {
  packageRoot: string;
  staged: string;
  additionalNotices?: readonly string[];
}): Promise<string[]> {
  const entry = path.join(input.packageRoot, 'src/update-cli.ts');
  const library = path.join(input.staged, 'lib');
  const destination = path.join(input.staged, PACKED_UPDATER_BIN);
  const native = darwinProgramNativePackaging({
    entrypoint: entry,
    entryPath: 'entrypoints/update.js',
    directory: 'entrypoints',
  });
  const built = await Bun.build({
    entrypoints: [entry],
    target: 'bun',
    minify: true,
    metafile: true,
    outdir: library,
    define: {
      DEVKIT_PACKAGE_ROOT_FROM_ENTRY: JSON.stringify(
        path.relative(path.dirname(PACKED_UPDATER_BIN), '.').replaceAll(path.sep, '/'),
      ),
    },
    plugins: [native.plugin],
    naming: {
      entry: 'entrypoints/update.js',
      chunk: 'entrypoints/[name]-[hash].[ext]',
      asset: 'entrypoints/[name]-[hash].[ext]',
    },
  });
  if (!built.success)
    throw new AggregateError(built.logs, 'Standalone updater build failed');
  const executable = built.outputs.find(
    (output) => output.kind === 'entry-point' && output.path === destination,
  );
  if (!executable) throw new Error('Standalone updater entrypoint output missing');
  const text = await executable.text();
  for (const output of built.outputs) {
    if (!output.path.startsWith(`${library}${path.sep}`))
      throw new Error('Standalone updater output escapes the covered runtime');
    await mkdir(path.dirname(output.path), { recursive: true });
    await writeFile(output.path, Buffer.from(await output.arrayBuffer()));
  }
  for (const asset of native.assets) {
    await mkdir(path.dirname(path.join(library, asset.outputPath)), { recursive: true });
    await writeFile(path.join(library, asset.outputPath), asset.bytes);
  }
  await writeFile(destination, normalizeUpdaterShebang(text));
  await chmod(destination, PACKED_UPDATER_MODE);
  if (!built.metafile) throw new Error('Standalone updater build inputs missing');
  const inputs = bundleInputs(built.metafile);
  const notices = await bundledDependencyNotices(inputs);
  notices.push(...(input.additionalNotices ?? []));
  await writeFile(path.join(library, 'THIRD_PARTY_NOTICES.txt'), notices.join('\n\n'));
  return inputs;
}
