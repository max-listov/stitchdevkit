import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

const IdentitySchema = z.object({
  name: z.string(),
  version: z.string(),
  license: z.unknown().optional(),
});

/** Notices follow the bundler's actual inputs, never a reconstructed dependency graph. */
export async function bundledDependencyNotices(
  inputs: readonly string[],
): Promise<string[]> {
  const owners = new Map<string, z.infer<typeof IdentitySchema>>();
  for (const input of inputs) {
    const file = path.resolve(input);
    const segments = file.split(path.sep);
    const boundary = segments.lastIndexOf('node_modules');
    if (boundary < 0) continue;
    const packageName = segments[boundary + 1];
    if (!packageName) throw new Error('updater-notice-package-owner-missing');
    const root = segments
      .slice(0, boundary + (packageName.startsWith('@') ? 3 : 2))
      .join(path.sep);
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
        const licenses = (await readdir(root, { withFileTypes: true }))
          .filter(
            (file) =>
              file.isFile() &&
              /^(?:licen[cs]e|copying|notice)(?:[._-].*)?$/i.test(file.name),
          )
          .sort((a, b) => a.name.localeCompare(b.name));
        const text = await Promise.all(
          licenses.map((file) => readFile(path.join(root, file.name), 'utf8')),
        );
        return `${identity.name}@${identity.version}\n${text.length ? text.join('\n\n') : JSON.stringify(identity.license ?? null)}`;
      }),
  );
}
