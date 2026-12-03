import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

const IdentitySchema = z.object({
  name: z.string(),
  version: z.string(),
  license: z.unknown().optional(),
});

/** The directory of the installed package a file belongs to, or null for a file outside `node_modules`. */
export function installedPackageRoot(file: string): string | null {
  const segments = path.resolve(file).split(path.sep);
  const boundary = segments.lastIndexOf('node_modules');
  if (boundary < 0) return null;
  const packageName = segments[boundary + 1];
  if (!packageName) throw new Error('updater-notice-package-owner-missing');
  return segments
    .slice(0, boundary + (packageName.startsWith('@') ? 3 : 2))
    .join(path.sep);
}

/** The licence and notice files at the top of an installed package, by name. */
export async function installedPackageNotices(root: string): Promise<string[]> {
  return (await readdir(root, { withFileTypes: true }))
    .filter(
      (file) =>
        file.isFile() && /^(?:licen[cs]e|copying|notice)(?:[._-].*)?$/i.test(file.name),
    )
    .map((file) => file.name)
    .sort((a, b) => a.localeCompare(b));
}

/** Notices follow the bundler's actual inputs, never a reconstructed dependency graph. */
export async function bundledDependencyNotices(
  inputs: readonly string[],
): Promise<string[]> {
  const owners = new Map<string, z.infer<typeof IdentitySchema>>();
  for (const input of inputs) {
    const root = installedPackageRoot(input);
    if (root === null) continue;
    if (!owners.has(root))
      owners.set(
        root,
        IdentitySchema.parse(
          JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')),
        ),
      );
  }
  return Promise.all(
    [...owners]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(async ([root, identity]) => {
        const text = await Promise.all(
          (await installedPackageNotices(root)).map((name) =>
            readFile(path.join(root, name), 'utf8'),
          ),
        );
        return `${identity.name}@${identity.version}\n${text.length ? text.join('\n\n') : JSON.stringify(identity.license ?? null)}`;
      }),
  );
}
