import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

/*
 * `bunx <name>` runs a bin that is installed where it is typed, and otherwise downloads the
 * registry package called `<name>`. The package is `stitchdevkit`; `devkit-quality` and the
 * other entries of its `bin` are names of programs inside it. A documented `bunx devkit-quality`
 * typed in a directory with no installation (the folder a release was downloaded into) fetches
 * whatever the registry holds under that name: a stranger's code in place of the verification.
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
    expect(bins.has('devkit-apps-install')).toBe(true);
    expect(binsRunAsPackages('bunx devkit-apps-install --help', bins)).toEqual([
      'devkit-apps-install',
    ]);
    expect(binsRunAsPackages('bunx --bun devkit-quality check', bins)).toEqual([
      'devkit-quality',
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
});
