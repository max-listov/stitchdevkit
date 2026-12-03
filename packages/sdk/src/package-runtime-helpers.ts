import { cp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { inspectNativeArtifact } from 'stitchkit/files/packaging';
import { installedDependency } from './installed-dependency.ts';

/** Every file a bundle was built from, absolute: the bundler names them from the working directory. */
export function bundleInputs(metafile: Bun.BuildMetafile | undefined): string[] {
  if (!metafile) throw new Error('bundle-inputs-missing: the build reported no metafile');
  return Object.keys(metafile.inputs).map((input) => path.resolve(input));
}

/**
 * A small private compiled core keeps terminal state primitives without its optional UI runtime.
 * Returns its notice and every installed file it read: the bundle's inputs, the declarations it
 * copies and the licence.
 *
 * Its whitespace and comments are left out: the bundler heads each module it inlines with a comment
 * naming the module's path relative to the directory the packer runs in, so the same tree packed
 * from two directories gave two archives.
 */
export async function buildTerminalCore(
  packageRoot: string,
  staged: string,
): Promise<{ notice: string; read: string[] }> {
  const entry = Bun.resolveSync('stitchkit-tui/core', packageRoot);
  const built = await Bun.build({
    entrypoints: [entry],
    target: 'bun',
    external: ['zod'],
    minify: { whitespace: true },
    metafile: true,
  });
  const output = built.outputs[0];
  if (!built.success || built.outputs.length !== 1 || !output)
    throw new AggregateError(built.logs, 'Private terminal core build failed');
  const bytes = Buffer.from(await output.arrayBuffer());
  const imports = new Bun.Transpiler({ loader: 'js' }).scanImports(bytes);
  if (
    inspectNativeArtifact(bytes) !== 'no-loader' ||
    imports.some((item) => item.path !== 'zod')
  )
    throw new Error('private-terminal-core-has-unexpected-runtime-dependency');
  await writeFile(path.join(staged, 'release/src/terminal-core.js'), bytes);

  const types = path.join(staged, 'types/release/vendor/terminal-core');
  const declarations = (f: string) => !f.endsWith('.js') && !f.endsWith('.map');
  await mkdir(types, { recursive: true });
  await cp(path.dirname(entry), types, { recursive: true, filter: declarations });
  const copied = (
    await readdir(path.dirname(entry), { recursive: true, withFileTypes: true })
  )
    .filter((item) => item.isFile() && declarations(item.name))
    .map((item) => path.join(item.parentPath, item.name));
  await writeFile(
    path.join(staged, 'types/release/src/terminal-core.d.ts'),
    "export * from '../vendor/terminal-core/index.js';\n",
  );
  const dependency = await installedDependency('stitchkit-tui', packageRoot);
  if (!dependency) throw new Error('private-terminal-core-source-missing');
  const licence = path.join(dependency.root, 'LICENSE');
  return {
    notice: `${dependency.metadata.name}@${dependency.metadata.version}\n${await readFile(licence, 'utf8')}`,
    read: [...bundleInputs(built.metafile), ...copied, licence],
  };
}

/** The application helper owns no operational SDK or native loader. Returns the files it was built from. */
export async function buildApplicationRuntimeHelper(
  packageRoot: string,
  staged: string,
): Promise<string[]> {
  const built = await Bun.build({
    entrypoints: [path.join(packageRoot, 'release/src/runtime.ts')],
    target: 'bun',
    minify: true,
    metafile: true,
  });
  const output = built.outputs[0];
  if (!built.success || built.outputs.length !== 1 || !output)
    throw new AggregateError(built.logs, 'Application runtime helper build failed');
  const bytes = Buffer.from(await output.arrayBuffer());
  if (inspectNativeArtifact(bytes) !== 'no-loader')
    throw new Error('application-runtime-helper-has-native-loader');
  await writeFile(path.join(staged, 'release/src/runtime.js'), bytes);
  return bundleInputs(built.metafile);
}
