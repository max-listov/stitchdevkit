import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

const ManifestSchema = z.object({
  name: z.string().optional(),
  bin: z.union([z.string(), z.record(z.string(), z.string())]).optional(),
});

/** The names of a package and of its commands; a package of a scope is called without it. */
function namesIn(manifest: string): string[] {
  if (!existsSync(manifest)) return [];
  const { name, bin } = ManifestSchema.parse(JSON.parse(readFileSync(manifest, 'utf8')));
  return [
    ...(name === undefined ? [] : [name.replace(/^@[^/]+\//, '')]),
    ...(typeof bin === 'object' ? Object.keys(bin) : []),
  ];
}

/** What the programs a file belongs to are called: the packages above it, up to the root. */
export class ProgramNames {
  readonly #known = new Map<string, ReadonlySet<string>>();

  of(file: string, root?: string): ReadonlySet<string> {
    return this.#above(path.dirname(path.resolve(file)), root);
  }

  #above(directory: string, root: string | undefined): ReadonlySet<string> {
    const known = this.#known.get(directory);
    if (known) return known;
    const parent = path.dirname(directory);
    const names = new Set([
      ...namesIn(path.join(directory, 'package.json')),
      ...(directory === root || parent === directory ? [] : this.#above(parent, root)),
    ]);
    this.#known.set(directory, names);
    return names;
  }
}
