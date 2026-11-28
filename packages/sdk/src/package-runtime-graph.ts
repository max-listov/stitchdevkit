import { readFile } from 'node:fs/promises';
import { builtinModules } from 'node:module';
import path from 'node:path';
import { z } from 'zod';
import { sha256Hex } from './canonical-json.ts';
import { Sha256HexSchema } from './wire-primitives.ts';

/** What the packed `package.json` says about the part of the package an application runs. */
export const RuntimeGraphSchema = z.strictObject({
  schema: z.literal('devkit-runtime-graph/v1'),
  digest: Sha256HexSchema,
});
export type RuntimeGraph = z.infer<typeof RuntimeGraphSchema>;

/** The package entries an application imports while it runs; everything else is development and release tooling. */
const RUNTIME_ENTRIES: readonly string[] = [
  'release/src/runtime.js',
  'src/release-transition-entry.js',
];

const BUILTINS: ReadonlySet<string> = new Set(builtinModules);

const IMPORTABLE = /\.(?:[cm]?js)$/;

function packageNameOf(specifier: string): string {
  const parts = specifier.split('/');
  return specifier.startsWith('@')
    ? parts.slice(0, 2).join('/')
    : (parts[0] ?? specifier);
}

function isBuiltin(specifier: string): boolean {
  return (
    specifier.startsWith('node:') ||
    specifier.startsWith('bun:') ||
    specifier === 'bun' ||
    BUILTINS.has(specifier.split('/')[0] ?? specifier)
  );
}

/**
 * One digest for what an application runs of a staged package: the bytes of every file the runtime
 * entries reach through relative imports, and the exact version of every package they import.
 *
 * A release that moves none of it leaves the application's behaviour as it was, whatever the
 * linter, the engine or the updater did; a release that moves any of it changes what runs.
 */
export async function runtimeGraphDigest(input: {
  staged: string;
  dependencies: Readonly<Record<string, string>>;
}): Promise<RuntimeGraph> {
  const files = new Map<string, string>();
  const packages = new Set<string>();
  const queue = RUNTIME_ENTRIES.map((entry) => path.join(input.staged, entry));
  while (queue.length > 0) {
    const file = queue.shift();
    if (file === undefined) continue;
    const relative = path.relative(input.staged, file).split(path.sep).join('/');
    if (files.has(relative)) continue;
    const bytes = await readFile(file);
    files.set(relative, sha256Hex(bytes));
    if (!IMPORTABLE.test(file)) continue;
    for (const item of new Bun.Transpiler({ loader: 'js' }).scanImports(bytes)) {
      if (item.path.startsWith('.'))
        queue.push(path.resolve(path.dirname(file), item.path));
      else if (!isBuiltin(item.path)) packages.add(packageNameOf(item.path));
    }
  }
  const versions: Record<string, string> = {};
  for (const name of [...packages].sort()) {
    const version = input.dependencies[name];
    if (version === undefined)
      throw new Error(
        `runtime-graph-undeclared-package: the runtime entries import ${name}, which the package does not declare`,
      );
    versions[name] = version;
  }
  const canonical = JSON.stringify({
    files: Object.fromEntries([...files].sort(([a], [b]) => a.localeCompare(b))),
    packages: versions,
  });
  return {
    schema: 'devkit-runtime-graph/v1',
    digest: sha256Hex(canonical),
  };
}
