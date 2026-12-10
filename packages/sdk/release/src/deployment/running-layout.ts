import { mkdir, readdir, readFile, readlink } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import { isMissing, lstatOrNull } from '../../../src/fs-presence.ts';
import { RELEASE_CURRENT_LINK } from '../contract/static-site-contract.ts';
import { PRODUCT_REGISTRY_RELATIVE_SEGMENTS } from './roots.ts';

/**
 * What the engine laid out for a deployment, recorded by the engine itself.
 *
 * The release machine learns a deployment's repository and environment file from its node, and
 * the node answers from the layout of the deployment it already runs. A path worked out again from
 * the profile would be a second guess beside the engine's own: a running deployment that named its
 * file before the node had a profile would be moved onto an empty one. So the engine writes the
 * paths it released with into the deployment's state on every release, and the node reads them.
 */
const DeploymentLayoutRecordSchema = z.strictObject({
  schema: z.literal('deployment-layout/v1'),
  repositoryRoot: AbsolutePathSchema,
  environmentFile: AbsolutePathSchema,
});
type DeploymentLayoutRecord = z.infer<typeof DeploymentLayoutRecordSchema>;

const PRODUCT_REGISTRY_SCHEMA = 'product-release-registry/v1';

/** Where, under a deployment's root, the engine records the layout it released with. */
export function deploymentLayoutRecordFile(runtimeRoot: string): string {
  return path.join(runtimeRoot, 'state/runtime/deployment-layout.json');
}

/** Where a release links the deployment's environment file: `<release>/<environment link>`. */
export function releaseEnvironmentLink(
  releaseRoot: string,
  environmentLink: string,
): string {
  return path.join(releaseRoot, environmentLink);
}

/** The engine's record of the paths this release runs with; rewritten only when they change. */
export async function recordDeploymentLayout(input: {
  runtimeRoot: string;
  repositoryRoot: string;
  environmentFile: string;
}): Promise<void> {
  const record: DeploymentLayoutRecord = {
    schema: 'deployment-layout/v1',
    repositoryRoot: path.resolve(input.repositoryRoot),
    environmentFile: path.resolve(input.environmentFile),
  };
  const file = deploymentLayoutRecordFile(input.runtimeRoot);
  const text = `${JSON.stringify(record, null, 2)}\n`;
  if ((await readTextOrNull(file)) === text) return;
  await mkdir(path.dirname(file), { recursive: true });
  await writeFileAtomic(file, text, { mode: 0o644, durability: 'directory' });
}

/** A deployment the node runs: a `current` release under its root. */
export type RunningDeploymentLayout =
  | { status: 'absent' }
  | {
      status: 'running';
      repositoryRoot: string | null;
      environmentFile: string | null;
      /** The product registries its state holds: the standard one, else any registry document. */
      productRegistries: string[];
    };

/**
 * The layout of the deployment rooted at `runtimeRoot`, as its engine left it: the record when an
 * engine that writes one released it, otherwise what the current release itself holds — the
 * environment link the engine made in it and the Git worktree file that names its repository.
 * A root with no current release runs nothing, and its paths are the node's to place.
 */
export async function readRunningDeploymentLayout(
  runtimeRoot: string,
  environmentLink: string,
): Promise<RunningDeploymentLayout> {
  const current = path.join(runtimeRoot, RELEASE_CURRENT_LINK);
  if (!(await lstatOrNull(current))?.isSymbolicLink()) return { status: 'absent' };
  const productRegistries = await productRegistriesIn(runtimeRoot);
  const recorded = await readTextOrNull(deploymentLayoutRecordFile(runtimeRoot));
  if (recorded !== null) {
    const record = DeploymentLayoutRecordSchema.parse(JSON.parse(recorded));
    return {
      status: 'running',
      repositoryRoot: record.repositoryRoot,
      environmentFile: record.environmentFile,
      productRegistries,
    };
  }
  return {
    status: 'running',
    repositoryRoot: await worktreeRepository(current),
    environmentFile: await linkTarget(releaseEnvironmentLink(current, environmentLink)),
    productRegistries,
  };
}

/**
 * The product registry a running deployment publishes into, found by what it is rather than by
 * a name: the engine's own file when it is there, otherwise the documents of the registry's schema
 * directly under the deployment's runtime state (a declaration could once name the file).
 */
async function productRegistriesIn(runtimeRoot: string): Promise<string[]> {
  const standard = path.join(runtimeRoot, ...PRODUCT_REGISTRY_RELATIVE_SEGMENTS);
  if ((await lstatOrNull(standard))?.isFile()) return [standard];
  const directory = path.dirname(standard);
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (cause) {
    if (isMissing(cause)) return [];
    throw cause;
  }
  const found: string[] = [];
  for (const name of names.filter((entry) => entry.endsWith('.json')).sort()) {
    const file = path.join(directory, name);
    if (!(await lstatOrNull(file))?.isFile()) continue;
    const text = await readTextOrNull(file);
    try {
      if (text !== null && JSON.parse(text)?.schema === PRODUCT_REGISTRY_SCHEMA)
        found.push(file);
    } catch {
      // tolerates: a file that is not JSON; it is not a product registry, and the search names only those that are.
    }
  }
  return found;
}

/** The bare repository a release worktree belongs to: `gitdir: <repository>/worktrees/<name>`. */
async function worktreeRepository(release: string): Promise<string | null> {
  const text = await readTextOrNull(path.join(release, '.git'));
  const gitdir = text === null ? null : /^gitdir: (.+)$/mu.exec(text)?.[1]?.trim();
  if (!gitdir) return null;
  const worktrees = path.dirname(path.resolve(release, gitdir));
  return path.basename(worktrees) === 'worktrees' ? path.dirname(worktrees) : null;
}

async function linkTarget(link: string): Promise<string | null> {
  if (!(await lstatOrNull(link))?.isSymbolicLink()) return null;
  return path.resolve(path.dirname(link), await readlink(link));
}

async function readTextOrNull(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8');
  } catch (cause) {
    if (isMissing(cause)) return null;
    throw cause;
  }
}
