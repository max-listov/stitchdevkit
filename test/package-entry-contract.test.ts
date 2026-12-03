import { describe, expect, test } from 'bun:test';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { moduleSpecifiers } from '../packages/sdk/src/module-specifiers.ts';
import { discoverWorkspacePackages } from '../scripts/package-contract.ts';
import { runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const EntryPointsSchema = z.object({
  exports: z.union([z.string(), z.record(z.string(), z.string())]).optional(),
  bin: z.union([z.string(), z.record(z.string(), z.string())]).optional(),
  peerDependencies: z.record(z.string(), z.string()).optional(),
  peerDependenciesMeta: z
    .record(z.string(), z.object({ optional: z.boolean().optional() }))
    .optional(),
});

function entryFiles(packageRoot: string, metadata: z.infer<typeof EntryPointsSchema>) {
  const files: string[] = [];
  const add = (target: string | undefined) => {
    if (target?.endsWith('.ts')) files.push(path.resolve(packageRoot, target));
  };
  /*
   * Only the main entry counts. A named subpath is something a consumer opts
   * into by importing it, which is exactly how an optional dependency is meant
   * to be reached — `./probes/mcp` and its SDK are the intended shape.
   */
  add(typeof metadata.exports === 'string' ? metadata.exports : metadata.exports?.['.']);
  if (typeof metadata.bin === 'string') add(metadata.bin);
  else for (const target of Object.values(metadata.bin ?? {})) add(target);
  return files;
}

/** Every bare specifier reachable from `entries` by following relative imports. */
async function reachableDependencies(entries: string[]): Promise<Set<string>> {
  const bare = new Set<string>();
  const seen = new Set<string>();
  const queue = [...entries];
  while (queue.length > 0) {
    const file = queue.pop();
    if (!file || seen.has(file)) continue;
    seen.add(file);
    const source = await readFile(file, 'utf8').catch(() => null);
    if (source === null) continue;
    for (const { value: specifier } of moduleSpecifiers(file, source)) {
      if (specifier.startsWith('.')) {
        // The runtime's own resolver reads the specifier; a data file has no imports to follow.
        const resolved = Bun.resolveSync(specifier, path.dirname(file));
        if (resolved.endsWith('.ts')) queue.push(resolved);
        continue;
      }
      if (specifier.startsWith('node:')) continue;
      const segments = specifier.split('/');
      bare.add(
        specifier.startsWith('@') ? segments.slice(0, 2).join('/') : (segments[0] ?? ''),
      );
    }
  }
  return bare;
}

describe('package entry contract', () => {
  /*
   * A declared bin must be committed executable. Installing the workspace marks
   * bin targets executable, so a mode-644 bin turns a fresh checkout dirty the
   * moment dependencies are installed — and the packer refuses to build a
   * release from a dirty tree. The failure surfaces only on a clean machine,
   * which is to say only in CI, at the end of a release.
   */
  test('every declared bin is committed executable', async () => {
    const root = path.resolve(import.meta.dir, '..');
    const offenders: string[] = [];
    for (const entry of await discoverWorkspacePackages(root)) {
      const metadata = EntryPointsSchema.parse(
        JSON.parse(await readFile(path.join(entry.directory, 'package.json'), 'utf8')),
      );
      const targets =
        typeof metadata.bin === 'string'
          ? [metadata.bin]
          : Object.values(metadata.bin ?? {});
      for (const target of targets) {
        const absoluteTarget = path.resolve(entry.directory, target);
        const file = path.relative(root, absoluteTarget);
        const listed = await runProcess(['git', 'ls-files', '-s', '--', file], root);
        if (listed.stdout.length > 0) {
          if (!listed.stdout.startsWith('100755')) offenders.push(file);
          continue;
        }
        /* Untracked review-tree bins are committed with their working-tree mode; verify +x on disk. */
        // tolerates: missing bin file is treated as non-executable and recorded as an offender.
        const stat = await lstat(absoluteTarget).catch(() => null);
        if (!stat?.isFile() || (stat.mode & 0o111) === 0) offenders.push(file);
      }
    }
    expect(offenders).toEqual([]);
  });

  /*
   * The packer refuses a workspace whose versions disagree, and it is the last
   * thing to run before a tag is published. Checking the same equality in the
   * gates moves that refusal to the edit that caused it.
   */
  test('every package carries the same lockstep version as the root', async () => {
    const root = path.resolve(import.meta.dir, '..');
    const rootVersion = z
      .object({ version: z.string() })
      .parse(JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))).version;
    const packages = await discoverWorkspacePackages(root);
    expect(
      packages.map((entry) => `${entry.metadata.name}@${entry.metadata.version}`),
    ).toEqual(packages.map((entry) => `${entry.metadata.name}@${rootVersion}`));
  });

  /*
   * A peer that no source file imports is a compatibility statement, not a
   * requirement, and Bun installs a required peer whether or not the consumer
   * asked for it. Biome is the whole difference between a 13 MB install and a
   * 144 MB one: Quality ships configs and Grit plugins that Biome reads, and
   * imports nothing from it, so every consumer that does not lint was paying
   * 131 MB for a linter it never runs. The range stays declared — a consumer
   * that does have Biome is still held to it — and only the forced install is
   * gone.
   */
  test('a third-party peer nothing imports is optional', async () => {
    const root = path.resolve(import.meta.dir, '..');
    for (const entry of await discoverWorkspacePackages(root)) {
      const metadata = EntryPointsSchema.parse(
        JSON.parse(await readFile(path.join(entry.directory, 'package.json'), 'utf8')),
      );
      const peers = Object.keys(metadata.peerDependencies ?? {});
      if (peers.length === 0) continue;
      const reachable = await reachableDependencies(
        entryFiles(entry.directory, metadata),
      );
      const forced = peers.filter(
        (name) =>
          !reachable.has(name) &&
          metadata.peerDependenciesMeta?.[name]?.optional !== true,
      );
      expect({ package: entry.metadata.name, forcedUnimportedPeers: forced }).toEqual({
        package: entry.metadata.name,
        forcedUnimportedPeers: [],
      });
    }
  });

  /*
   * `optional` normally promises the package still loads without the
   * dependency. A consumer that believed the manifest and skipped the install
   * gets a resolution error at import time, not a degraded feature, when an
   * optional peer is reachable from the main entry or a bin.
   */
  test('no optional peer is reachable from the main entry or a bin', async () => {
    const root = path.resolve(import.meta.dir, '..');
    for (const entry of await discoverWorkspacePackages(root)) {
      const metadata = EntryPointsSchema.parse(
        JSON.parse(await readFile(path.join(entry.directory, 'package.json'), 'utf8')),
      );
      const optionalPeers = Object.entries(metadata.peerDependenciesMeta ?? {})
        .filter(([, meta]) => meta.optional === true)
        .map(([name]) => name);
      if (optionalPeers.length === 0) continue;
      const reachable = await reachableDependencies(
        entryFiles(entry.directory, metadata),
      );
      expect({
        package: entry.metadata.name,
        reachableOptionalPeers: optionalPeers.filter((name) => reachable.has(name)),
      }).toEqual({ package: entry.metadata.name, reachableOptionalPeers: [] });
    }
  });

  /*
   * The single package depends on nothing of its own family through a peer: StitchKit and the
   * other libraries it needs are ordinary dependencies. It keeps two peers. Zod is required,
   * because the schemas it exports are the application's own Zod objects and two copies of a
   * library make their declarations disagree; the linter is optional, because its presets only
   * configure it.
   */
  test('the peers are the application Zod and the optional linter, and none names a StitchDevKit package or StitchKit', async () => {
    const root = path.resolve(import.meta.dir, '..');
    for (const entry of await discoverWorkspacePackages(root)) {
      const metadata = EntryPointsSchema.parse(
        JSON.parse(await readFile(path.join(entry.directory, 'package.json'), 'utf8')),
      );
      expect({
        package: entry.metadata.name,
        peers: Object.keys(metadata.peerDependencies ?? {}).sort(),
        optional: Object.entries(metadata.peerDependenciesMeta ?? {})
          .filter(([, meta]) => meta.optional === true)
          .map(([name]) => name)
          .sort(),
      }).toEqual({
        package: entry.metadata.name,
        peers: ['@biomejs/biome', 'zod'],
        optional: ['@biomejs/biome'],
      });
    }
  });
});

/*
 * Every module a shipped source reaches must itself be shipped.
 *
 * `files` is an allowlist, so a new module is invisible to it until someone
 * remembers. One was forgotten and the suite published a command it could not
 * execute: the CLI listed `backlog-declaration` among its operations, printed
 * it in `--help`, and answered `Cannot find module './declared-requirements'`.
 * Three consumers met it within the hour.
 *
 * Nothing local could have caught it. The gates run from the working tree,
 * where the file is always present, and `consumer-verify` checks the suite's
 * origin and integrity rather than whether its CLI can do what it advertises —
 * a green receipt around a missing feature. So the question is asked of the
 * manifest: from each shipped entry, follow every relative import, static or
 * dynamic, and require the target to be shipped too.
 */
describe('every public entry resolves to something shipped', () => {
  /*
   * `exports` and `files` are two lists that must agree, and nothing made them.
   * A subpath naming a module the allowlist omits resolves to nothing in a
   * consumer's tree — the same shape as the module that shipped without its
   * entry, seen from the other side: one was importable and absent, this one
   * would be present and unreachable.
   */
  test('no exported subpath names a file the allowlist leaves out', async () => {
    const root = path.resolve(import.meta.dir, '..');
    const packages = await discoverWorkspacePackages(root);
    const unreachable: string[] = [];
    let checked = 0;
    for (const entry of packages) {
      const manifest: { files?: string[]; exports?: Record<string, string> } =
        await Bun.file(path.join(entry.directory, 'package.json')).json();
      const shipped = new Set(manifest.files ?? []);
      for (const [subpath, target] of Object.entries(manifest.exports ?? {})) {
        /* A wildcard names a directory, and a directory entry ships all of it. */
        if (subpath.includes('*')) continue;
        checked += 1;
        const relative = target.replace(/^\.\//, '');
        if (shipped.has(relative)) continue;
        if (
          [...shipped].some(
            (allowed) => !allowed.includes('.') && relative.startsWith(`${allowed}/`),
          )
        ) {
          continue;
        }
        unreachable.push(`${entry.metadata.name}: ${subpath} -> ${relative}`);
      }
    }
    expect(checked).toBeGreaterThan(5);
    expect(unreachable).toEqual([]);
  });
});

describe('the allowlist reaches everything the allowlist ships', () => {
  test('no shipped module imports one that was left out', async () => {
    const root = path.resolve(import.meta.dir, '..');
    const packages = await discoverWorkspacePackages(root);
    const missing: string[] = [];
    let scanned = 0;
    let edges = 0;
    for (const entry of packages) {
      /*
       * Read from the manifest on disk rather than from the parsed metadata.
       * The schema keeps the fields the suite cares about and `files` is not
       * one of them, so the first version of this test asked
       * `entry.metadata.files ?? []`, scanned nothing, and passed over the
       * exact defect it was written for — green across an empty scan, in the
       * guard against a shipping mistake.
       */
      const manifest: { files?: string[] } = await Bun.file(
        path.join(entry.directory, 'package.json'),
      ).json();
      const shipped = new Set(manifest.files ?? []);
      /* A directory entry ships every module beneath it, so each of those is read too. */
      const modules = new Set([...shipped].filter((file) => file.endsWith('.ts')));
      for (const directory of shipped) {
        if (directory.includes('.')) continue;
        for await (const file of new Bun.Glob(`${directory}/**/*.ts`).scan({
          cwd: entry.directory,
        }))
          modules.add(file);
      }
      for (const file of modules) {
        const absolute = path.join(entry.directory, file);
        const text = await Bun.file(absolute)
          .text()
          .catch(() => null);
        if (text === null) continue;
        scanned += 1;
        for (const { value: specifier } of moduleSpecifiers(absolute, text)) {
          if (!specifier.startsWith('.')) continue;
          edges += 1;
          const target = path
            .relative(entry.directory, path.resolve(path.dirname(absolute), specifier))
            .replaceAll('\\', '/');
          /* npm always ships the manifest; it is never named in `files`. */
          if (target === 'package.json') continue;
          if (shipped.has(target)) continue;
          /* A directory entry ships everything beneath it. */
          if (
            [...shipped].some(
              (allowed) => !allowed.includes('.') && target.startsWith(`${allowed}/`),
            )
          ) {
            continue;
          }
          missing.push(`${entry.metadata.name}: ${file} imports ${target}`);
        }
      }
    }
    /*
     * The denominator, asserted before the verdict. Zero missing over zero
     * files read is the same sentence as zero missing over the whole suite.
     */
    expect(scanned).toBeGreaterThan(15);
    expect(edges).toBeGreaterThan(20);
    expect(missing).toEqual([]);
  });
});

/*
 * The contracts share the syntax reader and are shown a tree with a known answer: relative imports are followed whether static or dynamic, node built-ins are dropped,
 * a scoped package is named by its scope and package, and a module nothing reaches is not read.
 */
describe('the import readers the contracts rely on', () => {
  const tempRoot = temporaryRoots();

  test('module edges include types and ignore generated code and comments', () => {
    expect(
      moduleSpecifiers(
        'entry.ts',
        [
          "import type { A } from './types';",
          "export type { B } from './reexported';",
          'export * from "./runtime";',
          "const lazy = import('./lazy');",
          'const code = "export * from \'./generated\'";',
          "// import { C } from './comment';",
        ].join('\n'),
      ).map(({ value, typeOnly }) => ({ value, typeOnly })),
    ).toEqual([
      { value: './types', typeOnly: true },
      { value: './reexported', typeOnly: true },
      { value: './runtime', typeOnly: false },
      { value: './lazy', typeOnly: false },
    ]);
    expect(() => moduleSpecifiers('invalid.ts', 'import {broken')).toThrow(
      'Module syntax is invalid',
    );
  });

  test('reachable dependencies follow relative imports and report bare packages only', async () => {
    const root = await tempRoot('devkit-reachable-');
    await writeFile(
      path.join(root, 'entry.ts'),
      [
        "import { readFile } from 'node:fs/promises';",
        "import { z } from 'zod';",
        "import { helper } from './helper.ts';",
        "const lazy = import('./lazy.ts');",
      ].join('\n'),
    );
    await writeFile(
      path.join(root, 'helper.ts'),
      "import { a } from '@scope/pkg/deep/path';\n",
    );
    await writeFile(path.join(root, 'lazy.ts'), "import { b } from 'plain/sub';\n");
    await writeFile(path.join(root, 'unreached.ts'), "import { c } from 'never';\n");
    expect(await reachableDependencies([path.join(root, 'entry.ts')])).toEqual(
      new Set(['zod', '@scope/pkg', 'plain']),
    );
  });
});
