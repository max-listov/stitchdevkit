import path from 'node:path';
import { z } from 'zod';
import { devkitVersion } from '../devkit-version.ts';
import {
  type GateToolIdentity,
  GateToolIdentitySchema,
  gateReuseRefusal,
  gateToolIdentity,
  readGateAttestation,
} from '../gate-attestation.ts';
import {
  type InstalledRelease,
  InstalledReleaseRefusal,
  verifyInstalledRelease,
} from '../installed-release.ts';
import { DEVKIT_PACKAGE_NAME } from '../package-identity.ts';
import { GitShaSchema, isGitSha, Sha256HexSchema } from '../wire-primitives.ts';
import { canonicalSourceDigest, gateInputDigest } from './digests.ts';
import { gateLockFiles } from './gate-lock-paths.ts';
import { readConsumerReceiptFile } from './receipt-read.ts';
import {
  CONSUMER_GATE_DECLARATION_PATH,
  CONSUMER_RECEIPT_PATH,
  type ConsumerGateDeclaration,
  ConsumerGateDeclarationSchema,
  type ConsumerReceipt,
  ConsumerReceiptSchema,
  type ConsumerState,
} from './schemas.ts';
import { consumerShellCommand, json, metadataOutput, relativeFile } from './support.ts';

/**
 * Self-verification: a consumer looks only at its own tree.
 *
 * Libraries know no consumer identities. The consumer owns its receipt, gate
 * declaration and evidence, so one repository cannot affect another's status.
 */

type LoadedDependency = {
  name: string;
  packageFiles: string[];
  version: string;
  sourceSha: string;
  archivePath: string;
};

/** The consumer's gate as it declares it, with the absolute paths of the files that describe it. */
export type GateDeclaration = {
  root: string;
  receiptPath: string;
  gateDeclarationPath: string;
  gate: ConsumerGateDeclaration;
  attestationPath: string;
};

export type LoadedSelf = GateDeclaration & {
  receipt: ConsumerReceipt;
  /** The installed release as the machine verified it, or why it could not be. */
  release: InstalledRelease | null;
  releaseError: InstalledReleaseRefusal | null;
  dependencies: LoadedDependency[];
};

export type DependencyStatus = {
  name: string;
  version: string | null;
  sourceSha: string | null;
  artifactSha256: string | null;
  state: ConsumerState;
  details: string[];
};

export type SelfStatus = {
  consumerSha: string | null;
  dependencies: DependencyStatus[];
};

export const ConsumerGateProofSchema = z.object({
  schemaVersion: z.literal(1),
  status: z.enum(['verified', 'stale', 'unverified']),
  consumerSha: GitShaSchema.nullable(),
  sourceDigest: Sha256HexSchema,
  gateDigest: Sha256HexSchema,
  attestationDigest: Sha256HexSchema.nullable(),
  commands: z.array(z.string().min(1)).min(1),
  toolIdentity: GateToolIdentitySchema,
  refusal: z.string().min(1).nullable(),
});
export type ConsumerGateProof = z.infer<typeof ConsumerGateProofSchema>;

function packageSpec(packageJson: Record<string, unknown>, packageName: string): string {
  const sections = z
    .object({
      dependencies: z.record(z.string(), z.string()).optional(),
      devDependencies: z.record(z.string(), z.string()).optional(),
      optionalDependencies: z.record(z.string(), z.string()).optional(),
      peerDependencies: z.record(z.string(), z.string()).optional(),
    })
    .parse(packageJson);
  const specs = Object.values(sections).flatMap((section) => {
    const spec = section?.[packageName];
    return spec === undefined ? [] : [spec];
  });
  if (specs.length !== 1) {
    throw new Error(`${packageName} must occur in exactly one dependency section`);
  }
  const spec = specs[0];
  if (!spec) throw new Error(`${packageName} dependency is unavailable`);
  return spec;
}

/**
 * The consumer's gate declaration alone. Judging what a gate proved needs no more than this, and
 * not the verification of the installed release `loadSelf` adds, which asks this machine's key.
 */
export async function loadGateDeclaration(rootInput: string): Promise<GateDeclaration> {
  const root = path.resolve(rootInput);
  const gateDeclarationPath = relativeFile(
    root,
    CONSUMER_GATE_DECLARATION_PATH,
    'gateDeclarationPath',
  );
  const gate = ConsumerGateDeclarationSchema.parse(await json(gateDeclarationPath));
  return {
    root,
    receiptPath: relativeFile(root, CONSUMER_RECEIPT_PATH, 'receiptPath'),
    gateDeclarationPath,
    gate,
    attestationPath: relativeFile(root, gate.attestationPath, 'attestationPath'),
  };
}

/** Load the consumer's own receipt, declaration and the release it installs. */
export async function loadSelf(
  rootInput: string,
  options: { publicKeyPem?: string } = {},
): Promise<LoadedSelf> {
  const declaration = await loadGateDeclaration(rootInput);
  const { root } = declaration;
  const receiptFile = await readConsumerReceiptFile(root);
  if (receiptFile.status !== 'ok') throw receiptFile.cause;
  const receipt = ConsumerReceiptSchema.parse(receiptFile.value);
  let release: InstalledRelease | null = null;
  let releaseError: InstalledReleaseRefusal | null = null;
  try {
    release = await verifyInstalledRelease({
      root,
      ...(options.publicKeyPem === undefined
        ? {}
        : { publicKeyPem: options.publicKeyPem }),
    });
  } catch (error) {
    if (!(error instanceof InstalledReleaseRefusal)) throw error;
    releaseError = error;
  }
  const record = release?.record;
  return {
    ...declaration,
    receipt,
    release,
    releaseError,
    dependencies: [
      {
        name: DEVKIT_PACKAGE_NAME,
        packageFiles: receipt.packageFiles,
        version: record?.version ?? '',
        sourceSha: record?.sourceSha ?? '',
        archivePath: path.resolve(root, receipt.archive),
      },
    ],
  };
}

/*
 * The gate declaration is deliberately NOT excluded: changing the declared
 * commands or impact is a change of the experiment, so it must move the gate
 * digest and invalidate reuse.
 */
export function excludedFromDigest(loaded: GateDeclaration): string[] {
  return [
    loaded.receiptPath,
    loaded.attestationPath,
    ...gateLockFiles(loaded.attestationPath),
  ]
    .map((file) => path.relative(loaded.root, file))
    .map((file) => file.replaceAll('\\', '/'));
}

function status(
  loaded: LoadedDependency & { archiveSha256?: string | null },
  state: ConsumerState,
  details: string[],
): DependencyStatus {
  return {
    name: loaded.name,
    version: loaded.version === '' ? null : loaded.version,
    sourceSha: loaded.sourceSha === '' ? null : loaded.sourceSha,
    artifactSha256: loaded.archiveSha256 ?? null,
    state,
    details,
  };
}

/**
 * Whether the package files point at the archive the receipt names, and the archive is the one the
 * signed record names. The verification of the record itself is `verifyInstalledRelease`.
 */
async function inspectDependencyArtifactBinding(
  loaded: LoadedSelf,
  dependency: LoadedDependency,
): Promise<string[]> {
  const problems: string[] = [];
  for (const packageFile of dependency.packageFiles) {
    const packageFilePath = relativeFile(loaded.root, packageFile, 'packageFiles');
    const packageJson = z
      .record(z.string(), z.unknown())
      .parse(await json(packageFilePath));
    const spec = packageSpec(packageJson, dependency.name);
    const installedArchive = path.resolve(
      path.dirname(packageFilePath),
      spec.replace(/^file:/, ''),
    );
    if (!spec.startsWith('file:') || installedArchive !== dependency.archivePath) {
      problems.push(
        `${packageFile} does not point ${dependency.name} to the archive the receipt names`,
      );
    }
  }
  if (loaded.releaseError) problems.push(loaded.releaseError.message);
  return problems;
}

async function inspectDependency(
  loaded: LoadedSelf,
  dependency: LoadedDependency,
  shared: {
    refusal: string | null;
    attestationDigest: string | null;
  },
): Promise<DependencyStatus> {
  const problems = await inspectDependencyArtifactBinding(loaded, dependency);
  const bound = {
    ...dependency,
    archiveSha256: loaded.release?.archiveSha256 ?? null,
  };
  if (problems.length > 0) return status(bound, 'invalid', problems);
  /*
   * The machine's own record of a gate run against these bytes. The receipt carries no claim about
   * it any more: a claim committed with the tree changed in a fifth of a project's commits and
   * proved nothing a gate run on this machine does not.
   */
  if (shared.attestationDigest === null) return status(bound, 'unverified', []);
  return status(
    bound,
    shared.refusal === null ? 'verified' : 'stale',
    shared.refusal === null ? [] : [`gate reuse blocked: ${shared.refusal}`],
  );
}

/**
 * The runtime a gate run on this machine would have now: Bun's version and, when the declaration
 * names a probe, its output. A probe that fails refuses rather than reading as a different runtime.
 */
export async function currentGateToolIdentity(
  declaration: GateDeclaration,
): Promise<GateToolIdentity> {
  const probe = declaration.gate.runtimeProbe;
  if (!probe) return gateToolIdentity();
  const output = await metadataOutput(consumerShellCommand(probe), declaration.root);
  if (output.exitCode !== 0) throw new Error(`Runtime identity probe failed: ${probe}`);
  return gateToolIdentity({ command: probe, output: output.output });
}

async function inspectShared(loaded: LoadedSelf): Promise<{
  consumerSha: string | null;
  sourceDigest: string;
  gateDigest: string;
  refusal: string | null;
  attestationDigest: string | null;
  toolIdentity: GateToolIdentity;
}> {
  const git = await metadataOutput(['git', 'rev-parse', 'HEAD'], loaded.root);
  const consumerSha = git.exitCode === 0 && isGitSha(git.output) ? git.output : null;
  const excludedPaths = excludedFromDigest(loaded);
  const sourceDigest = await canonicalSourceDigest({
    root: loaded.root,
    excludedPaths,
  });
  const gateDigest = await gateInputDigest({
    root: loaded.root,
    excludedPaths,
    excludedPatterns: loaded.gate.impact.excludedPaths,
  });
  const attestation = await readGateAttestation(loaded.attestationPath);
  const toolIdentity = await currentGateToolIdentity(loaded);
  return {
    consumerSha,
    sourceDigest,
    gateDigest,
    refusal: gateReuseRefusal({
      attestation,
      gateDigest,
      commands: loaded.gate.commands,
      toolIdentity,
      devkitVersion: devkitVersion(),
    }),
    attestationDigest: attestation?.attestationDigest ?? null,
    toolIdentity,
  };
}

/**
 * Whether the gate attestation still holds for the working tree as it is now, read-only. A release
 * candidate, a commit, is judged by `candidateGateProof` instead.
 */
export async function inspectConsumerGateProof(input: {
  root: string;
  publicKeyPem?: string;
}): Promise<ConsumerGateProof> {
  const loaded = await loadSelf(
    input.root,
    input.publicKeyPem === undefined ? {} : { publicKeyPem: input.publicKeyPem },
  );
  const shared = await inspectShared(loaded);
  const dependencies: DependencyStatus[] = [];
  for (const dependency of loaded.dependencies) {
    dependencies.push(await inspectDependency(loaded, dependency, shared));
  }
  const invalid = dependencies.filter((dependency) => dependency.state === 'invalid');
  if (invalid.length > 0) {
    throw new Error(
      `Consumer dependency boundary is invalid: ${invalid
        .map((dependency) => `${dependency.name}: ${dependency.details.join(', ')}`)
        .join('; ')}`,
    );
  }
  const allVerified = dependencies.every((dependency) => dependency.state === 'verified');
  const status =
    allVerified && shared.refusal === null
      ? 'verified'
      : shared.attestationDigest === null
        ? 'unverified'
        : 'stale';
  return ConsumerGateProofSchema.parse({
    schemaVersion: 1,
    status,
    consumerSha: shared.consumerSha,
    sourceDigest: shared.sourceDigest,
    gateDigest: shared.gateDigest,
    attestationDigest: shared.attestationDigest,
    commands: loaded.gate.commands,
    toolIdentity: shared.toolIdentity,
    refusal: shared.refusal,
  });
}

/** Read-only view of this consumer's own accountability state. */
export async function inspectSelf(input: {
  root: string;
  publicKeyPem?: string;
}): Promise<SelfStatus> {
  const loaded = await loadSelf(input.root, {
    ...(input.publicKeyPem === undefined ? {} : { publicKeyPem: input.publicKeyPem }),
  });
  const shared = await inspectShared(loaded);
  const dependencies: DependencyStatus[] = [];
  for (const dependency of loaded.dependencies) {
    dependencies.push(await inspectDependency(loaded, dependency, shared));
  }
  return { consumerSha: shared.consumerSha, dependencies };
}
