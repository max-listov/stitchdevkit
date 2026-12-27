import { lstat, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';
import type { ReleaseProject } from '../contract/project.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import {
  initializeProductReleaseRegistry,
  readProductReleaseRegistry,
} from '../product/product-release-registry.ts';
import {
  assertGitVersionSupported,
  readGitVersionOutput,
} from '../system/git-version.ts';
import {
  type AccountCommand,
  ensureUnitAccounts,
  FirstHostAccountSchema,
} from './first-host-accounts.ts';

const ProvisionStatusSchema = z.enum(['created', 'unchanged']);

export const FirstHostPrepareResultSchema = z.strictObject({
  schema: z.literal('first-host-prepare/v1'),
  projectId: z.string().min(1),
  runtimeRoot: z.strictObject({
    path: z.string().min(1),
    status: ProvisionStatusSchema,
  }),
  stateRoot: z.strictObject({
    path: z.string().min(1),
    status: ProvisionStatusSchema,
  }),
  repository: z.strictObject({
    path: z.string().min(1),
    branch: z.string().min(1),
    status: ProvisionStatusSchema,
  }),
  productReleaseRegistry: z
    .strictObject({
      path: z.string().min(1),
      status: ProvisionStatusSchema,
    })
    .nullable(),
  /** The accounts the units run as; empty when nothing of the deployment runs under systemd. */
  accounts: z.array(FirstHostAccountSchema),
});
export type FirstHostPrepareResult = z.infer<typeof FirstHostPrepareResultSchema>;

async function ensureDirectory(
  target: string,
  refusalCode: string,
): Promise<'created' | 'unchanged'> {
  const existing = await orNullWhenAbsent(() => lstat(target));
  if (existing === null) {
    await mkdir(target, { recursive: true });
    return 'created';
  }
  if (existing.isSymbolicLink() || !existing.isDirectory()) {
    throw new Error(
      `${refusalCode}: ${target} exists and is not a non-symlink directory`,
    );
  }
  return 'unchanged';
}

async function ensureBareRepository(
  repositoryRoot: string,
  branch: string,
): Promise<'created' | 'unchanged'> {
  const existing = await orNullWhenAbsent(() => lstat(repositoryRoot));
  if (existing === null) {
    await mkdir(path.dirname(repositoryRoot), { recursive: true });
    await runStageCommand({
      command: 'git',
      args: ['init', '--bare', `--initial-branch=${branch}`, repositoryRoot],
      cwd: path.dirname(repositoryRoot),
      pathPolicy: 'bounded-system',
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
    });
    return 'created';
  }
  if (existing.isSymbolicLink() || !existing.isDirectory()) {
    throw new Error(
      `first-host-repository-conflict: ${repositoryRoot} exists and is not a bare repository directory`,
    );
  }
  const bare = await runStageCommand({
    command: 'git',
    args: ['rev-parse', '--is-bare-repository'],
    cwd: repositoryRoot,
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  if (bare.exitCode !== 0 || bare.stdout.trim() !== 'true') {
    throw new Error(
      `first-host-repository-conflict: ${repositoryRoot} exists and is not a bare git repository`,
    );
  }
  return 'unchanged';
}

async function ensureProductReleaseRegistry(
  registryFile: string,
): Promise<'created' | 'unchanged'> {
  const existing = await orNullWhenAbsent(() => lstat(registryFile));
  if (existing === null) {
    await mkdir(path.dirname(registryFile), { recursive: true });
    await initializeProductReleaseRegistry(registryFile);
    return 'created';
  }
  if (existing.isSymbolicLink() || !existing.isFile()) {
    throw new Error(
      `first-host-product-registry-conflict: ${registryFile} exists and is not a regular file`,
    );
  }
  const registry = await readProductReleaseRegistry(registryFile);
  if (registry.status === 'unknown') {
    throw new Error(
      `first-host-product-registry-conflict: ${registryFile} exists and is not a valid product-release-registry/v1 (${registry.reason})`,
    );
  }
  return 'unchanged';
}

/**
 * Provision the node prerequisites for a project's first release in one
 * idempotent step: the accounts its units run as, runtime/state roots, the trusted bare
 * repository and (when declared) an empty `product-release-registry/v1`.
 *
 * Refuses if `git` is below `MINIMUM_GIT_VERSION` or if any target path already
 * exists in a conflicting state. Repeating on an already prepared node changes
 * nothing.
 */
export async function prepareFirstHostNode(input: {
  project: ReleaseProject;
  gitVersion?: () => Promise<string | null>;
  accountCommand?: AccountCommand;
}): Promise<FirstHostPrepareResult> {
  await assertGitVersionSupported(input.gitVersion ?? (() => readGitVersionOutput()));
  const runtimeRootPath = path.resolve(releaseRuntimeRoot(input.project));
  const stateRootPath = path.join(runtimeRootPath, 'state');
  const repositoryPath = path.resolve(input.project.repositoryRoot);
  const accounts = await ensureUnitAccounts(input.project, input.accountCommand);
  const runtimeRootStatus = await ensureDirectory(
    runtimeRootPath,
    'first-host-runtime-root-conflict',
  );
  const stateRootStatus = await ensureDirectory(
    stateRootPath,
    'first-host-state-root-conflict',
  );
  const repositoryStatus = await ensureBareRepository(
    repositoryPath,
    input.project.branch,
  );
  const registryFile = input.project.productRelease?.registryFile;
  const productReleaseRegistry =
    registryFile === undefined
      ? null
      : {
          path: path.resolve(registryFile),
          status: await ensureProductReleaseRegistry(path.resolve(registryFile)),
        };
  return FirstHostPrepareResultSchema.parse({
    schema: 'first-host-prepare/v1',
    projectId: input.project.id,
    runtimeRoot: { path: runtimeRootPath, status: runtimeRootStatus },
    stateRoot: { path: stateRootPath, status: stateRootStatus },
    repository: {
      path: repositoryPath,
      branch: input.project.branch,
      status: repositoryStatus,
    },
    productReleaseRegistry,
    accounts,
  });
}
