import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

/*
 * `bunx <name>` runs a bin that is installed where it is typed, and otherwise downloads the
 * registry package called `<name>`. The package is `stitchdevkit`; `devkit` is the one program
 * inside it. A documented `bunx devkit` typed in a directory with no installation (the folder a
 * release was downloaded into) fetches whatever the registry holds under that name: a stranger's
 * code in place of the verification. A program that is no longer there, `devkit-` and the name of
 * a subcommand, ends the same way: the reader who has no such program asks the registry for it.
 */

const ROOT = path.resolve(import.meta.dir, '..');
const PackageBinsSchema = z.object({
  name: z.string(),
  bin: z.record(z.string(), z.string()),
});

/** Every `bunx <bin>` in the text whose name is one of the package's bins rather than a package. */
export function binsRunAsPackages(text: string, bins: ReadonlySet<string>): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(/\bbunx\s+(?:--bun\s+)?([@a-z0-9][\w./@-]*)/g)) {
    const name = match[1] ?? '';
    if (bins.has(name)) found.push(name);
  }
  return found;
}

/** The programs the package once had beside `devkit`; each is a subcommand of it now. */
const FORMER_PROGRAMS = [
  'apps-install',
  'artifact-gate',
  'deps',
  'dev',
  'doctor',
  'land',
  'quality',
  'release',
  'run',
  'update',
  'vendored',
  'verify',
];
const HYPHENATED = new RegExp(
  `(?<![-/.\\w])devkit-(?:${FORMER_PROGRAMS.join('|')})(?![-/.\\w]*[-/\\w])`,
  'g',
);

/**
 * Every subcommand written as a program of its own, by line. A name that is a whole quoted string or a
 * part of a pattern is not said to a person: it is a label of a unit, or a script of an older layout.
 */
export function subcommandsWrittenAsPrograms(text: string): string[] {
  return text.split('\n').flatMap((line, index) =>
    [...line.matchAll(HYPHENATED)]
      .filter((match) => {
        const quote = line[match.index - 1] ?? '';
        const whole = /['"]/.test(quote) && line[match.index + match[0].length] === quote;
        return !whole && !/\(\?[:!<=]/.test(line);
      })
      .map((match) => `${index + 1}: ${match[0]}`),
  );
}

async function packageBins(): Promise<{ name: string; bins: Set<string> }> {
  const manifest = PackageBinsSchema.parse(
    JSON.parse(await readFile(path.join(ROOT, 'packages/sdk/package.json'), 'utf8')),
  );
  /* A bin named like its package resolves to that package either way, so it is not the hazard. */
  return {
    name: manifest.name,
    bins: new Set(Object.keys(manifest.bin).filter((bin) => bin !== manifest.name)),
  };
}

describe('a documented command runs a package, not a bin by its name', () => {
  test('finds a bin typed after bunx and leaves a package name alone', async () => {
    const { name, bins } = await packageBins();
    expect(bins.has('devkit')).toBe(true);
    expect(binsRunAsPackages('bunx devkit apps-install --help', bins)).toEqual([
      'devkit',
    ]);
    expect(binsRunAsPackages('bunx --bun devkit quality check', bins)).toEqual([
      'devkit',
    ]);
    expect(
      binsRunAsPackages(
        `bunx ${name} --help\nbun run suite:verify m.json\nbunx tsc`,
        bins,
      ),
    ).toEqual([]);
  });

  test('no Markdown in the repository types a bin of the package after bunx', async () => {
    const { bins } = await packageBins();
    const offenders: string[] = [];
    const read: string[] = [];
    /* One pattern per scan: Bun's glob matches nothing for a brace list of `**` patterns. */
    for (const pattern of [
      '*.md',
      'docs/**/*.md',
      'packages/**/*.md',
      'packages/sdk/release/templates/**/*.md',
    ]) {
      for await (const file of new Bun.Glob(pattern).scan({ cwd: ROOT, dot: false })) {
        if (file.includes('node_modules/')) continue;
        read.push(file);
        for (const bin of binsRunAsPackages(
          await readFile(path.join(ROOT, file), 'utf8'),
          bins,
        ))
          offenders.push(`${file}: bunx ${bin}`);
      }
    }
    /* The document that once carried the hazard is among those read, so an empty scan is red. */
    expect(read).toContain('docs/architecture/consumer-adoption.md');
    expect(offenders).toEqual([]);
  });

  test('finds a subcommand written as a program and leaves labels and files alone', () => {
    expect(
      subcommandsWrittenAsPrograms(
        [
          'Run: devkit-quality plugins .devkit/plugins',
          'see `devkit-run`.',
          "attribution: 'devkit-run',",
          'docs/architecture/devkit-deps.md and stitchdevkit-release-1',
          'devkit-run-line.service',
          'const SCRIPT = /(?:devkit-verify)/u;',
          'devkit quality check',
        ].join('\n'),
      ),
    ).toEqual(['1: devkit-quality', '2: devkit-run']);
  });

  test('nothing the package says or ships names a subcommand as a program', async () => {
    const offenders: string[] = [];
    const read: string[] = [];
    /* What was called so in an earlier version stays called so in the record of that version. */
    const records = /CHANGELOG\.md$|CONSUMER_BREAKING_CHANGES\.md$|^docs\/decisions\//;
    for (const pattern of [
      '*.md',
      'docs/**/*.md',
      'packages/**/*.md',
      'packages/sdk/**/src/**/*.ts',
      'packages/sdk/release/templates/**/*',
    ])
      for await (const file of new Bun.Glob(pattern).scan({ cwd: ROOT, dot: false })) {
        if (file.includes('node_modules/') || records.test(file)) continue;
        read.push(file);
        for (const found of subcommandsWrittenAsPrograms(
          await readFile(path.join(ROOT, file), 'utf8'),
        ))
          offenders.push(`${file}:${found}`);
      }
    expect(read).toContain('packages/sdk/quality/src/verdict.ts');
    expect(offenders).toEqual([]);
  });
});
