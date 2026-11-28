import { existsSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

const StringMapSchema = z.record(z.string(), z.string());
export const DependencyMetadataSchema = z
  .object({
    name: z.string().regex(/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i),
    version: z.string().min(1),
    dependencies: StringMapSchema.default({}),
    optionalDependencies: StringMapSchema.default({}),
    peerDependencies: StringMapSchema.default({}),
    peerDependenciesMeta: z
      .record(z.string(), z.object({ optional: z.boolean().optional() }))
      .default({}),
    os: z.array(z.string()).optional(),
    cpu: z.array(z.string()).optional(),
  })
  .loose();

type DependencyMetadata = z.infer<typeof DependencyMetadataSchema>;
interface InstalledDependency {
  root: string;
  metadata: DependencyMetadata;
}

/** Node's normal nearest node_modules lookup, including packages without a package.json export. */
export async function installedDependency(
  name: string,
  from: string,
): Promise<InstalledDependency | undefined> {
  let directory = path.resolve(from);
  while (true) {
    const manifest = path.join(directory, 'node_modules', name, 'package.json');
    if (existsSync(manifest)) {
      const root = await realpath(path.dirname(manifest));
      const metadata = DependencyMetadataSchema.parse(
        JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')),
      );
      if (metadata.name !== name)
        throw new Error(`installed-dependency-identity-mismatch: ${name}`);
      return { root, metadata };
    }
    const parent = path.dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}
