import { isGitSha } from '../../../../src/wire-primitives.ts';
import {
  deliversTagged,
  readProductReleaseSource,
} from '../../product/product-release-preflight.ts';
import type { ReleaseUnit } from '../../release/unit-contract.ts';
import {
  runStageCommand,
  STAGE_COMMAND_CEILING_MS,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../command.ts';
import type { ReleaseSourceInput } from '../options-schema.ts';

/** The object advertised for this exact ref in the written bundle. */
export async function bundledRef(
  cwd: string,
  bundle: string,
  ref: string,
): Promise<string | null> {
  const listed = await runStageCommand({
    command: 'git',
    args: ['bundle', 'list-heads', bundle, ref],
    cwd,
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
  });
  const [object, name, extra] = listed.stdout.trim().split(/\s+/u);
  return object && isGitSha(object) && name === ref && !extra ? object : null;
}

/** Both ends agree on the product that these two bundled refs can deliver. */
export async function verifiedBundledProductTag(input: {
  cwd: string;
  bundle: string;
  branch: string;
  branchHead: string;
  sha: string;
  unit: ReleaseUnit;
}) {
  const { cwd, bundle, branch, branchHead, sha, unit } = input;
  const { tag, manifest } = await readProductReleaseSource({
    repositoryRoot: cwd,
    sha,
    unit,
  });
  const ref = `refs/tags/${tag}`;
  const object = await bundledRef(cwd, bundle, ref);
  if (!object) throw new Error('product-tag-missing-from-source-bundle');
  const peeled = await runStageCommand({
    command: 'git',
    args: ['rev-parse', '--verify', `${object}^{commit}`],
    cwd,
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  if (peeled.exitCode !== 0 || peeled.stdout.trim() !== sha) {
    throw new Error('product-tag-source-mismatch');
  }
  if (
    !(await deliversTagged(cwd, unit, manifest.version, sha, {
      sha: branchHead,
    }))
  ) {
    throw new Error(
      `product-bundle-delivery-mismatch: ${tag} at ${sha} cannot deliver ${branch} at ${branchHead}. Prepare the candidate again on the current branch and retry deploy.`,
    );
  }
  return { object, ref };
}

/** Import objects without changing refs, then validate the single declared product tag. */
export async function productSourceBundleRefspecs(
  options: ReleaseSourceInput,
  branchHead: string,
): Promise<string[]> {
  const declaration = options.project.productRelease;
  if (!declaration) return [];
  if (options.snapshotBase) throw new Error('product-release-requires-committed-source');
  if (!options.sourceBundle) throw new Error('product-source-bundle-missing');
  const cwd = options.project.repositoryRoot;
  // A node that already holds the branch may still lack the annotated tag object.
  // Unbundle imports both even then, without installing any of the advertised refs.
  await runStageCommand({
    command: 'git',
    args: ['bundle', 'unbundle', options.sourceBundle],
    cwd,
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  const { ref, object } = await verifiedBundledProductTag({
    cwd,
    bundle: options.sourceBundle,
    branch: options.project.branch,
    branchHead,
    sha: options.sha,
    unit: declaration.unit,
  });
  const existing = await runStageCommand({
    command: 'git',
    args: ['show-ref', '--verify', '--hash', ref],
    cwd,
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  if (existing.exitCode === 0 && existing.stdout.trim() !== object) {
    throw new Error('product-tag-conflict');
  }
  // No force refspec: Git's atomic fetch also rejects an existing conflicting tag.
  return [`${ref}:${ref}`];
}
