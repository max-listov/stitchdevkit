import path from 'node:path';
import { z } from 'zod';
import { readBoundedRegularFile, readBoundedRegularFileOrNull } from './bounded-file.ts';
import { assertConsumerPath } from './consumer-update/paths.ts';
import { isMissing } from './fs-presence.ts';

const WorkspaceDeclarationSchema = z.object({
  workspaces: z
    .union([z.array(z.string()), z.object({ packages: z.array(z.string()) })])
    .optional(),
});

function workspacePatterns(manifest: unknown): string[] {
  const { workspaces } = WorkspaceDeclarationSchema.parse(manifest);
  return Array.isArray(workspaces) ? workspaces : (workspaces?.packages ?? []);
}

function workspaceIncludes(patterns: readonly string[], relative: string): boolean {
  const matches = (pattern: string) =>
    new Bun.Glob(pattern.replace(/^\.\//, '').replace(/\/$/, '')).match(relative);
  return (
    patterns.some((pattern) => !pattern.startsWith('!') && matches(pattern)) &&
    !patterns.some((pattern) => pattern.startsWith('!') && matches(pattern.slice(1)))
  );
}

/** The `package.json` of every workspace member the root declares, as absolute paths. */
export async function workspaceManifestFiles(consumerRoot: string): Promise<string[]> {
  const root = path.resolve(consumerRoot);
  const text = await readBoundedRegularFileOrNull(path.join(root, 'package.json'));
  if (text === null) return [];
  const patterns = workspacePatterns(JSON.parse(text));
  const files = new Set<string>();
  for (const pattern of patterns) {
    if (pattern.startsWith('!')) continue;
    const glob = new Bun.Glob(
      `${pattern.replace(/^\.\//, '').replace(/\/$/, '')}/package.json`,
    );
    for await (const relative of glob.scan({ cwd: root, dot: false })) {
      const member = path.dirname(relative).replaceAll('\\', '/');
      /* A pattern such as `packages/**` also reaches packages installed under a member's node_modules. */
      if (
        !member.split('/').includes('node_modules') &&
        workspaceIncludes(patterns, member)
      )
        files.add(path.join(root, relative));
    }
  }
  return [...files].sort();
}

/** Membership, never lockfile existence, determines the install boundary. */
export async function resolveConsumerInstallRoots(
  consumerRoot: string,
  packageFiles: readonly string[],
): Promise<{ roots: string[]; manifests: string[]; packageRoots: Map<string, string> }> {
  const root = path.resolve(consumerRoot);
  const declarations = new Map<string, string[] | null>();
  async function declaration(directory: string): Promise<string[] | null> {
    const file = path.join(directory, 'package.json');
    if (declarations.has(file)) return declarations.get(file) ?? null;
    await assertConsumerPath(root, file, 'workspace manifest');
    let text: string;
    try {
      text = await readBoundedRegularFile(file, 1_048_576);
    } catch (error) {
      if (!isMissing(error)) throw error;
      declarations.set(file, null);
      return null;
    }
    const patterns = workspacePatterns(JSON.parse(text));
    declarations.set(file, patterns);
    return patterns;
  }
  const packageRoots = new Map<string, string>();
  for (const rawFile of packageFiles) {
    const file = path.resolve(root, rawFile);
    await assertConsumerPath(root, file, 'packageFile');
    const directory = path.dirname(file);
    if (path.basename(file) !== 'package.json' || (await declaration(directory)) === null)
      throw new Error(`Missing package manifest: ${file}`);
    let boundary = directory;
    let parent = directory;
    while (parent !== root) {
      parent = path.dirname(parent);
      const patterns = await declaration(parent);
      if (
        patterns &&
        workspaceIncludes(
          patterns,
          path.relative(parent, directory).replaceAll('\\', '/'),
        )
      ) {
        boundary = parent;
        break;
      }
    }
    packageRoots.set(file, boundary);
  }
  return {
    roots: [...new Set(packageRoots.values())],
    // Missing manifests are inputs too: adding one must invalidate a prepared plan.
    manifests: [...declarations.keys()],
    packageRoots,
  };
}
