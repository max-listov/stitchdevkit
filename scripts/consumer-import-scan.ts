import { stat } from 'node:fs/promises';
import path from 'node:path';
import { Glob } from 'bun';
import {
  ambientEnvironmentWith,
  commandText,
  runFiniteCommand,
} from '../packages/sdk/src/command.ts';
import { readTextOrNull } from '../packages/sdk/src/fs-presence.ts';

/**
 * What the checkouts of consumers import from this package, by module specifier.
 *
 * A public name or subpath leaves the package only after this read says nobody imports it. The
 * specifier is the package's own name and any subpath after it, so a module imported at
 * `stitchdevkit/release/read-only/lineage` is reported under that subpath, not under the root. A
 * namespace import and a dynamic `import()` use the whole module and are reported as `*`; a default
 * import as `default`. Files are the checkout's tracked files when it is a git repository, otherwise every
 * source file outside the directories no consumer writes by hand.
 *
 *     bun scripts/consumer-import-scan.ts <consumer root>...
 */
const PACKAGE = 'stitchdevkit';
const SOURCE = new Glob('**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}');
const GENERATED = /(^|\/)(node_modules|vendor|\.next|dist|\.devkit|\.git)\//;
const SPECIFIER = String.raw`['"](${PACKAGE}(?:\/[^'"]*)?)['"]`;
const NAMED = new RegExp(
  String.raw`\b(?:import|export)\s+(?:type\s+)?(?:[\w$]+\s*,\s*)?\{([^}]*)\}\s*from\s*${SPECIFIER}`,
  'g',
);
const NAMESPACE = new RegExp(
  String.raw`\b(?:import|export)\s+(?:type\s+)?\*(?:\s+as\s+[\w$]+)?\s+from\s*${SPECIFIER}`,
  'g',
);
const DEFAULT = new RegExp(
  String.raw`\bimport\s+(?:type\s+)?([\w$]+)\s*(?:,\s*\{[^}]*\}\s*)?from\s*${SPECIFIER}`,
  'g',
);
const DYNAMIC = new RegExp(String.raw`\bimport\(\s*${SPECIFIER}\s*\)`, 'g');
const BARE = new RegExp(String.raw`\bimport\s*${SPECIFIER}`, 'g');

export type ImportedNames = Map<string, Set<string>>;

function note(found: ImportedNames, specifier: string, name: string): void {
  const names = found.get(specifier) ?? new Set<string>();
  names.add(name);
  found.set(specifier, names);
}

/** The names one source text imports from this package. */
export function importsOf(text: string, found: ImportedNames = new Map()): ImportedNames {
  if (!text.includes(PACKAGE)) return found;
  for (const match of text.matchAll(NAMED)) {
    const [, list = '', specifier = ''] = match;
    for (const part of list.split(',')) {
      const name = part
        .trim()
        .replace(/^type\s+/, '')
        .split(/\s+as\s+/)[0]
        ?.trim();
      if (name) note(found, specifier, name);
    }
  }
  for (const match of text.matchAll(NAMESPACE))
    if (match[1] !== undefined) note(found, match[1], '*');
  for (const match of text.matchAll(DEFAULT))
    if (match[2] !== undefined) note(found, match[2], 'default');
  for (const match of text.matchAll(DYNAMIC))
    if (match[1] !== undefined) note(found, match[1], '*');
  for (const match of text.matchAll(BARE))
    if (match[1] !== undefined) note(found, match[1], '*');
  return found;
}

async function trackedFiles(root: string): Promise<string[] | null> {
  const listed = await runFiniteCommand({
    argv: ['git', '-C', root, 'ls-files', '-z'],
    environment: ambientEnvironmentWith({ LC_ALL: 'C' }),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 64 * 1024 * 1024 } },
    timeoutMs: 60_000,
  });
  if (listed.exitCode !== 0) {
    const detail = commandText(listed, 'stderr', { trim: true });
    if (listed.exitCode === 128 && detail.startsWith('fatal: not a git repository'))
      return null;
    throw new Error(
      `consumer-import-scan-git-failed: ${root}: exit ${listed.exitCode}: ${detail}`,
    );
  }
  return commandText(listed, 'stdout', { trim: false })
    .split('\0')
    .filter((file) => file !== '');
}

/** Every source file of a checkout that a person wrote: tracked ones, or the tree outside generated directories. */
async function sourceFiles(root: string): Promise<string[]> {
  if (!(await stat(root)).isDirectory())
    throw new Error(`consumer-import-scan-root-invalid: ${root}`);
  const tracked = await trackedFiles(root);
  const files =
    tracked ?? (await Array.fromAsync(SOURCE.scan({ cwd: root, onlyFiles: true })));
  return files.filter((file) => SOURCE.match(file) && !GENERATED.test(file));
}

/** The imports of every checkout named, with how many source files were read. */
export async function scanConsumerImports(roots: readonly string[]): Promise<{
  files: number;
  imports: ImportedNames;
  references: { root: string; file: string; specifier: string; names: string[] }[];
  missingFiles: string[];
}> {
  const imports: ImportedNames = new Map();
  const references: { root: string; file: string; specifier: string; names: string[] }[] =
    [];
  const missingFiles: string[] = [];
  let files = 0;
  for (const suppliedRoot of roots) {
    const root = path.resolve(suppliedRoot);
    for (const file of await sourceFiles(root)) {
      const source = path.join(root, file);
      const text = await readTextOrNull(source);
      if (text === null) {
        missingFiles.push(source);
        continue;
      }
      files++;
      for (const [specifier, names] of importsOf(text)) {
        references.push({ root, file, specifier, names: [...names].sort() });
        for (const name of names) note(imports, specifier, name);
      }
    }
  }
  return { files, imports, references, missingFiles };
}

if (import.meta.main) {
  const roots = Bun.argv.slice(2);
  if (roots.length === 0)
    throw new Error('usage: bun scripts/consumer-import-scan.ts <consumer root>...');
  const { files, imports, references, missingFiles } = await scanConsumerImports(roots);
  console.log(`files read: ${files}`);
  for (const file of missingFiles) console.log(`removed working-tree source: ${file}`);
  for (const hit of references)
    console.log(
      `${path.join(hit.root, hit.file)}: ${hit.specifier}: ${hit.names.join(',')}`,
    );
  for (const [specifier, names] of [...imports].sort(([a], [b]) => a.localeCompare(b)))
    console.log(specifier, names.size, [...names].sort().join(','));
}
