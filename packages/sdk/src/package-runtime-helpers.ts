import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { inspectNativeArtifact } from 'stitchkit/files/packaging';
import { installedDependency } from './installed-dependency.ts';

/** A small private compiled core keeps terminal state primitives without its optional UI runtime. */
export async function buildTerminalCore(
  packageRoot: string,
  staged: string,
): Promise<string> {
  const entry = Bun.resolveSync('stitchkit-tui/core', packageRoot);
  const built = await Bun.build({
    entrypoints: [entry],
    target: 'bun',
    external: ['zod'],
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
  await mkdir(types, { recursive: true });
  await cp(path.dirname(entry), types, {
    recursive: true,
    filter: (file) => !file.endsWith('.js') && !file.endsWith('.map'),
  });
  await writeFile(
    path.join(staged, 'types/release/src/terminal-core.d.ts'),
    "export * from '../vendor/terminal-core/index.js';\n",
  );
  const dependency = await installedDependency('stitchkit-tui', packageRoot);
  if (!dependency) throw new Error('private-terminal-core-source-missing');
  return `${dependency.metadata.name}@${dependency.metadata.version}\n${await readFile(path.join(dependency.root, 'LICENSE'), 'utf8')}`;
}

/** The application helper owns no operational SDK or native loader. */
export async function buildApplicationRuntimeHelper(
  packageRoot: string,
  staged: string,
): Promise<void> {
  const built = await Bun.build({
    entrypoints: [path.join(packageRoot, 'release/src/runtime.ts')],
    target: 'bun',
    minify: true,
  });
  const output = built.outputs[0];
  if (!built.success || built.outputs.length !== 1 || !output)
    throw new AggregateError(built.logs, 'Application runtime helper build failed');
  const bytes = Buffer.from(await output.arrayBuffer());
  if (inspectNativeArtifact(bytes) !== 'no-loader')
    throw new Error('application-runtime-helper-has-native-loader');
  await writeFile(path.join(staged, 'release/src/runtime.js'), bytes);
}
