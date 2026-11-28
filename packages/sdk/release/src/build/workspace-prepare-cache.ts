import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { ReleaseProject } from '../contract/project.ts';

const RelativePathSchema = z
  .string()
  .min(1)
  .refine(
    (value) =>
      !path.isAbsolute(value) &&
      !value.split('/').some((part) => part === '..' || part === '.') &&
      !/[\\\0\r\n]/u.test(value),
  );
const ManifestSchema = z.object({
  workspaces: z
    .union([
      z.array(RelativePathSchema),
      z.object({ packages: z.array(RelativePathSchema) }),
    ])
    .optional(),
});
const InputSchema = z.object({
  root: z.string().min(1),
  id: z.string().regex(/^[a-z0-9-]+$/u),
  statePath: RelativePathSchema,
  isolatedRoots: z.array(RelativePathSchema).default([]),
  generatedInputs: z.array(RelativePathSchema).default([]),
  generatedOutputs: z.array(RelativePathSchema).default([]),
  minimumColdPreparationDurationMs: z.number().int().nonnegative().optional(),
  retainedEntries: z.number().int().min(1).optional(),
});

/** Workspace membership owns manifests/modules; generators and isolated installs stay explicit. */
export async function defineWorkspacePrepareCache(
  input: z.input<typeof InputSchema>,
): Promise<NonNullable<ReleaseProject['prepareCache']>> {
  const config = InputSchema.parse(input);
  const root = await realpath(config.root);
  const keyFiles = new Set(config.generatedInputs);
  const candidatePaths = new Set(config.generatedOutputs);
  const assertInside = async (file: string) => {
    const actual = await realpath(path.join(root, file));
    if (!actual.startsWith(`${root}${path.sep}`))
      throw new Error(`workspace-path-outside-root: ${file}`);
  };
  const visited = new Set<string>();
  for (const installRoot of ['', ...config.isolatedRoots]) {
    if (visited.has(installRoot))
      throw new Error(`duplicate-workspace-install-root: ${installRoot}`);
    visited.add(installRoot);
    const manifestFile = path.posix.join(installRoot, 'package.json');
    await assertInside(manifestFile);
    const manifest = ManifestSchema.parse(
      JSON.parse(await readFile(path.join(root, manifestFile), 'utf8')),
    );
    const lockFile = path.posix.join(installRoot, 'bun.lock');
    await assertInside(lockFile);
    keyFiles.add(manifestFile);
    keyFiles.add(lockFile);
    candidatePaths.add(path.posix.join(installRoot, 'node_modules'));
    const patterns = Array.isArray(manifest.workspaces)
      ? manifest.workspaces
      : (manifest.workspaces?.packages ?? []);
    for (const pattern of patterns) {
      if (pattern.startsWith('!'))
        throw new Error('workspace-exclusion-pattern-not-supported');
      const glob = new Bun.Glob(path.posix.join(installRoot, pattern, 'package.json'));
      for await (const member of glob.scan({
        cwd: root,
        dot: false,
        onlyFiles: true,
        followSymlinks: false,
      })) {
        RelativePathSchema.parse(member);
        if (member.split('/').includes('node_modules'))
          throw new Error('workspace-pattern-includes-node-modules');
        await assertInside(member);
        keyFiles.add(member);
        candidatePaths.add(path.posix.join(path.posix.dirname(member), 'node_modules'));
      }
    }
  }
  for (const file of config.generatedInputs) await assertInside(file);
  return {
    id: config.id,
    statePath: config.statePath,
    keyFiles: [...keyFiles].sort(),
    candidatePaths: [...candidatePaths].sort(),
    minimumColdPreparationDurationMs: config.minimumColdPreparationDurationMs ?? 5_000,
    retainedEntries: config.retainedEntries ?? 2,
  };
}
