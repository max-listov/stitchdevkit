import { lstat, readdir, readFile, readlink } from 'node:fs/promises';
import path from 'node:path';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { canonicalDigest } from '../../../src/index.ts';
import type {
  ReleaseHostRequirement,
  ReleaseHostRequirementContext,
} from '../contract/adapters.ts';
import type { PrivateRuntimeEnvironment } from '../contract/environment.ts';
import type { ReleaseProject, RepositoryReleaseProject } from '../contract/project.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
import { assertBindingRoot } from '../process/process-binding-runtime.ts';
import { describeAttemptFailure } from './attempt.ts';
import type { RehearsalReceipt } from './evidence-schema.ts';
import { createReleaseLayout } from './layout.ts';
import type { ReleaseOptions } from './options-schema.ts';
import { runtimeEnvironmentFor } from './release-binding.ts';
import {
  type ReusedOutputBindingMap,
  ReusedOutputBindingMapSchema,
  reusedOutputSources,
} from './reused-output.ts';
import { getRuntimeStatePaths, omittedRuntimeStatePaths } from './runtime-state.ts';

function digest(bytes: string | Uint8Array): string {
  return sha256Hex(bytes);
}

/*
 * A declared identity entry may be a file or a directory. Directories exist so
 * a consumer can name a boundary once — a vendored directory — instead of
 * listing artifacts whose file names carry a version. A versioned name has to
 * be rewritten on every upgrade, and forgetting to fails as ENOENT during the
 * next release rather than during the update that caused it.
 */
export async function hashIdentityFiles(
  root: string,
  files: string[],
): Promise<Record<string, string>> {
  const entries = await Promise.all(
    [...files].sort().map(async (file): Promise<[string, string]> => {
      const target = path.join(root, file);
      const status = await lstat(target).catch((error: unknown) => {
        if (isMissing(error)) throw new ReleaseTreeFileMissingError(file, root);
        throw error;
      });
      if (status.isDirectory()) {
        return [file, await hashOutputEntry(target)];
      }
      return [file, digest(await readFile(target))];
    }),
  );
  return Object.fromEntries(entries);
}

/**
 * A file the candidate's identity names is not in the release tree, named with the declaration
 * that asks for it, which is what the project changes.
 */
export class ReleaseTreeFileMissingError extends Error {
  readonly code = 'release-tree-file-missing';
  constructor(
    readonly file: string,
    readonly root: string,
  ) {
    super(
      `release-tree-file-missing: ${file} is named by candidate.identityFiles and is not in the release tree ${root}; commit it, or declare candidate.identityFiles without it`,
    );
    this.name = 'ReleaseTreeFileMissingError';
  }
}

async function hashOutputEntry(
  target: string,
  options?: { assertContinue?: () => void; omitted?: ReadonlySet<string> },
): Promise<string> {
  const entries: Array<{ path: string; kind: 'file' | 'link'; digest: string }> = [];
  const omitted = options?.omitted;
  const visit = async (entryPath: string, relativePath: string): Promise<void> => {
    options?.assertContinue?.();
    if (omitted?.has(relativePath)) return;
    const status = await lstat(entryPath);
    if (status.isSymbolicLink()) {
      entries.push({
        path: relativePath,
        kind: 'link',
        digest: digest(await readlink(entryPath)),
      });
      return;
    }
    if (status.isFile()) {
      entries.push({
        path: relativePath,
        kind: 'file',
        digest: digest(await readFile(entryPath)),
      });
      return;
    }
    if (!status.isDirectory()) {
      throw new Error(`Unsupported component output entry: ${entryPath}`);
    }
    const children = await readdir(entryPath, { withFileTypes: true });
    for (const child of children.sort((left, right) =>
      left.name.localeCompare(right.name),
    )) {
      await visit(
        path.join(entryPath, child.name),
        relativePath ? `${relativePath}/${child.name}` : child.name,
      );
    }
  };
  await visit(target, '');
  return canonicalDigest(entries);
}

/**
 * The identity of a set of output trees, under one rule about what belongs to
 * them.
 *
 * The caller names the current project declaration or the retained generation's
 * runtime-state paths. A candidate cannot redefine the predecessor's omitted bytes.
 */
export async function hashOutputTrees(
  root: string,
  outputs: string[],
  options: (
    | { project: RepositoryReleaseProject }
    | { runtimeStatePaths: readonly string[] }
  ) & {
    assertContinue?: () => void;
  },
): Promise<Record<string, string>> {
  const runtimeStatePaths =
    'project' in options
      ? getRuntimeStatePaths(options.project)
      : options.runtimeStatePaths;
  const entries = await Promise.all(
    [...new Set(outputs)].sort().map(async (output): Promise<[string, string]> => {
      return [
        output,
        await hashOutputEntry(path.join(root, output), {
          ...(options.assertContinue ? { assertContinue: options.assertContinue } : {}),
          omitted: omittedRuntimeStatePaths(output, runtimeStatePaths),
        }),
      ];
    }),
  );
  return Object.fromEntries(entries);
}

/**
 * Every entry of the tree, including the ones the identity rule leaves out.
 *
 * A different question from `hashOutputTrees`, not a second answer to the same
 * one: that asks what an output tree *is*, this asks whether anything in it
 * changed at all. It exists for exactly one caller — reconciling a process
 * binding recorded before declared runtime-state paths stopped counting toward
 * identity — and its answer is only ever used to decide that nothing moved.
 */
export async function hashOutputTreesVerbatim(
  root: string,
  outputs: string[],
): Promise<Record<string, string>> {
  const entries = await Promise.all(
    [...new Set(outputs)].sort().map(async (output): Promise<[string, string]> => {
      return [output, await hashOutputEntry(path.join(root, output))];
    }),
  );
  return Object.fromEntries(entries);
}

export async function verifyReusedOutputBindings(
  project: ReleaseProject,
  bindings: ReusedOutputBindingMap,
): Promise<ReusedOutputBindingMap> {
  for (const [output, entry] of Object.entries(bindings)) {
    for (const binding of reusedOutputSources(entry)) {
      assertBindingRoot(
        path.join(releaseRuntimeRoot(project), 'releases'),
        { kind: 'Reusable output', name: output },
        binding,
      );
      const observed = await hashOutputTrees(binding.releaseRoot, [output], { project });
      if (observed[output] !== binding.digest)
        throw new Error(
          `Reusable output changed in its immutable release root: ${output}`,
        );
    }
  }
  return ReusedOutputBindingMapSchema.parse(bindings);
}

export function migrationFingerprint(pending: string[]): string | null {
  return pending.length === 0 ? null : digest([...pending].sort().join('\n'));
}

/** Every host requirement the release answers for: the project's own and those of the selected probes. */
function selectedHostRequirements(options: ReleaseOptions): ReleaseHostRequirement[] {
  return [
    ...options.project.hostRequirements,
    ...options.project.probes
      .filter((probe) => !options.plan || options.plan.probes.includes(probe.id))
      .flatMap((probe): ReleaseHostRequirement[] => [
        ...(probe.availability
          ? [
              {
                id: `${probe.id}-environment`,
                requirement: probe.availability.requirement,
                remediation: probe.availability.remediation,
                async check(context: ReleaseHostRequirementContext) {
                  const missing = probe.availability?.environmentNames.filter(
                    (name) => !context.environment[name],
                  );
                  if (missing?.length) {
                    throw new Error(`Missing environment names: ${missing.join(', ')}`);
                  }
                },
              },
            ]
          : []),
        ...(probe.prerequisites ?? []),
      ]),
  ];
}

/** A host requirement is runtime work: it sees the private file under the release binding. */
function hostRequirementContext(
  options: ReleaseOptions,
  privateEnvironment: PrivateRuntimeEnvironment,
  releaseRoot?: string,
): ReleaseHostRequirementContext {
  const layout = createReleaseLayout(options);
  return {
    project: options.project,
    sha: options.sha,
    releaseRoot: releaseRoot ?? layout.releaseRoot,
    stateRoot: layout.stateRoot,
    environment: runtimeEnvironmentFor(options, privateEnvironment, releaseRoot),
  };
}

/**
 * Lets each requirement bring onto the host what its check asks for, one after another.
 *
 * A run that prepares, seals or activates a release calls this once that release's
 * dependencies are installed; a run that only reads what serves never does. A required
 * preparation that fails throws with its cause; an optional one says why it failed and is left
 * to its check, which records the capability as skipped.
 */
export async function prepareHostRequirements(
  options: ReleaseOptions,
  privateEnvironment: PrivateRuntimeEnvironment,
): Promise<void> {
  const requirements = selectedHostRequirements(options).filter(
    (requirement) => requirement.prepare,
  );
  if (requirements.length === 0) return;
  const context = hostRequirementContext(options, privateEnvironment);
  for (const requirement of requirements) {
    try {
      await requirement.prepare?.(context);
    } catch (error) {
      if (requirement.requirement === 'required') {
        throw new Error(
          `Required host capability could not be prepared: ${requirement.id}. ${requirement.remediation}`,
          { cause: error },
        );
      }
      console.log(
        `→ optional host capability ${requirement.id} could not be prepared: ${describeAttemptFailure(error)}`,
      );
    }
  }
}

export async function runHostRequirements(
  options: ReleaseOptions,
  privateEnvironment: PrivateRuntimeEnvironment,
  releaseRoot?: string,
): Promise<RehearsalReceipt['requirements']> {
  const context = hostRequirementContext(options, privateEnvironment, releaseRoot);
  const evidence: RehearsalReceipt['requirements'] = {};
  for (const requirement of selectedHostRequirements(options)) {
    try {
      await requirement.check(context);
      evidence[requirement.id] = {
        status: 'passed',
        remediation: requirement.remediation,
      };
    } catch (error) {
      if (requirement.requirement === 'required') {
        throw new Error(
          `Required host capability failed: ${requirement.id}. ${requirement.remediation}`,
          { cause: error },
        );
      }
      evidence[requirement.id] = {
        status: 'skipped',
        remediation: requirement.remediation,
      };
    }
  }
  return evidence;
}
