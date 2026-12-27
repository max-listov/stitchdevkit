import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import {
  lstatOrNull,
  orNullWhenAbsent,
  readTextOrNull,
} from '../../../src/fs-presence.ts';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import type { PlacementNotApplicable } from '../contract/placement-applicability.ts';
import type { ReleaseProject } from '../contract/project.ts';
import {
  type ProductionRuntimeManifest,
  ProductionRuntimeManifestSchema,
} from '../contract/runtime-manifest.ts';
import type { ReleaseLayout } from '../engine/layout.ts';
import { pathExists } from '../engine/layout.ts';
import { readReleaseMetadata } from '../engine/metadata.ts';
import type { DeclaredPlacement } from '../release/passport-read.ts';
import {
  managedJournalPolicyArtifactPath,
  revisionBoundSystemdUnitArtifactPath,
} from '../supervisor/systemd-boot-binding.ts';
import {
  createProductionRuntimeManifest,
  manifestsEqual,
  writeDerivedReleaseEvidence,
} from './manifest-build.ts';
import {
  managedApplicationRuntimeIdentityBytes,
  managedApplicationRuntimeIdentityPath,
  manifestPath,
} from './manifest-paths.ts';
import {
  digestRuntimeManifestSource,
  readActiveRuntimeManifestSet,
} from './manifest-registry.ts';
import { recordedReleaseUnits, withRecordedRendering } from './release-units.ts';

const SUPPORTED_MANIFEST_TARGET_KINDS = new Set(['systemd', 'docker', 'static']);

/**
 * Refuse any manifest whose target kind this version does not support, naming the exact `kind`
 * read from disk before schema validation or any supervisor stop runs.
 */
export function assertSupportedManifestTargetKinds(raw: unknown): void {
  if (typeof raw !== 'object' || raw === null) return;
  const targets = Reflect.get(raw, 'targets');
  if (!Array.isArray(targets)) return;
  for (const target of targets) {
    if (typeof target !== 'object' || target === null) continue;
    const kind = Reflect.get(target, 'kind');
    if (typeof kind === 'string' && !SUPPORTED_MANIFEST_TARGET_KINDS.has(kind)) {
      throw new Error(
        `runtime-target-kind-unsupported: runtime manifest declares unsupported target kind '${kind}' (supported kinds: systemd, docker, static)`,
      );
    }
  }
}

export async function readProductionRuntimeManifest(
  layout: ReleaseLayout,
): Promise<ProductionRuntimeManifest | null> {
  const source = await readProductionRuntimeManifestSource(layout);
  if (source === null) return null;
  const parsed: unknown = JSON.parse(source);
  assertSupportedManifestTargetKinds(parsed);
  return ProductionRuntimeManifestSchema.parse(parsed);
}

/** The artifact exactly as it was written, for anything that must digest it. */
export async function readProductionRuntimeManifestSource(
  layout: ReleaseLayout,
): Promise<string | null> {
  const target = manifestPath(layout);
  if (!(await pathExists(target))) return null;
  return readFile(target, 'utf8');
}

type RuntimeManifestSubject = {
  layout: ReleaseLayout;
  project: ReleaseProject;
  /** The same key materialization sealed, resolved by the caller from the same tree. */
  repositoryId: string;
  /** The same placements materialization sealed, from the same passport. */
  placements: readonly DeclaredPlacement[];
  /** The same declared absences. */
  notApplicable: PlacementNotApplicable;
  /** The ports the node issued this deployment. */
  issuedPorts: Readonly<Record<string, string>> | undefined;
};

async function expectedProductionRuntimeManifest(
  input: RuntimeManifestSubject & { previousSha: string | null },
): Promise<ProductionRuntimeManifest | null> {
  const productRelease = input.project.productRelease
    ? (await readReleaseMetadata(input.layout)).productRelease
    : undefined;
  if (input.project.productRelease && !productRelease)
    throw new Error('product-runtime-evidence-missing');
  return createProductionRuntimeManifest({
    ...(productRelease ? { productRelease } : {}),
    project: input.project,
    repositoryId: input.repositoryId,
    placements: input.placements,
    notApplicable: input.notApplicable,
    issuedPorts: input.issuedPorts,
    releaseSha: path.basename(input.layout.releaseRoot),
    previousSha: input.previousSha,
  });
}

/**
 * Put back the rollback identity a failed rehearsal of the serving release overwrote.
 *
 * Up to 0.150.0 a rehearsal that found its release already prepared re-bound it
 * with the serving sha as its predecessor. When the release being rehearsed was
 * the one serving — a run that activated it and then failed its verification,
 * repeated — that wrote the release's own sha as the one to roll back to, into
 * a manifest every later verification compares with the declaration. Nothing
 * could then verify that release: the declaration names the predecessor its
 * metadata recorded at preparation, the manifest names itself.
 *
 * The rollback identity is the only part of the manifest read from the node
 * rather than from the declaration, so it is the only part repaired, and only
 * from the release's own metadata. A manifest that differs anywhere else is
 * left as it is, for the verification to refuse.
 */
export async function restoreRuntimeManifestRollbackIdentity(
  input: RuntimeManifestSubject,
): Promise<'unchanged' | 'restored'> {
  if (!input.project.runtimeManifest) return 'unchanged';
  const actual = await readProductionRuntimeManifest(input.layout);
  if (!actual) return 'unchanged';
  const expected = await expectedProductionRuntimeManifest({
    ...input,
    previousSha: (await readReleaseMetadata(input.layout)).previousSha,
  });
  if (
    !expected ||
    manifestsEqual(actual, expected) ||
    !manifestsEqual({ ...actual, rollbackIdentity: expected.rollbackIdentity }, expected)
  )
    return 'unchanged';
  await writeDerivedReleaseEvidence(
    manifestPath(input.layout),
    `${JSON.stringify(expected, null, 2)}\n`,
    0o644,
  );
  return 'restored';
}

/**
 * Verify the self-consistency of a retained release's sealed `runtime-manifest.json` during
 * rollback without comparing it against a newer checkout's evolved `devkit.config.ts`.
 *
 * Refuses release-SHA mismatches, cross-deployment/repository mismatches, digest drift against
 * the active manifest registry (when this release is registered there), and unit-digest drift
 * against the retained release's own `.release.json` activation bindings.
 */
async function assertRetainedRuntimeManifestIntegrity(input: {
  readonly layout: ReleaseLayout;
  readonly project: ReleaseProject;
  readonly repositoryId: string;
  readonly source: string;
  readonly actual: ProductionRuntimeManifest;
}): Promise<void> {
  const { layout, project, repositoryId, source, actual } = input;
  const expectedSha = path.basename(layout.releaseRoot);
  if (actual.releaseSha !== expectedSha) {
    throw new Error(
      `Production runtime manifest releaseSha differs from release root: expected ${expectedSha}, got ${actual.releaseSha}`,
    );
  }
  const declaredIdentity = resolveReleaseObservationIdentity(project);
  if (
    declaredIdentity &&
    canonicalJson(actual.identity) !== canonicalJson(declaredIdentity)
  ) {
    throw new Error(
      'Production runtime manifest identity differs from deployment identity',
    );
  }
  if (actual.repositoryId && actual.repositoryId !== repositoryId) {
    throw new Error(
      `Production runtime manifest repositoryId differs from release passport: expected ${repositoryId}, got ${actual.repositoryId}`,
    );
  }
  const activeSet = await readActiveRuntimeManifestSet(layout.runtimeRoot);
  const identityKey = canonicalJson(actual.identity);
  const active = activeSet.manifests.find(
    (entry) => canonicalJson(entry.identity) === identityKey,
  );
  if (
    active?.releaseSha === actual.releaseSha &&
    active.manifestSha256 !== digestRuntimeManifestSource(source)
  ) {
    throw new Error('Active runtime manifest digest conflicts with retained artifact');
  }
  const metadata = await orNullWhenAbsent(() => readReleaseMetadata(layout));
  const bindings = metadata?.processActivation?.bindings;
  const runtimeBindings = project.processSupervisor.runtimeBindings;
  if (bindings && runtimeBindings?.kind === 'systemd') {
    const unitShaByName = new Map(
      recordedReleaseUnits(actual).map((unit) => [unit.unit, unit.sha256]),
    );
    for (const [processName, binding] of Object.entries(bindings)) {
      if (binding.sha !== actual.releaseSha || !binding.supervisorDefinitionSha256)
        continue;
      const unitName = runtimeBindings.processes[processName]?.unit;
      if (!unitName) continue;
      const recordedSha = unitShaByName.get(unitName);
      if (
        recordedSha !== undefined &&
        recordedSha !== binding.supervisorDefinitionSha256
      ) {
        throw new Error(
          `Production runtime manifest unit digest conflicts with retained release metadata: ${unitName}`,
        );
      }
    }
  }
}

export async function assertProductionRuntimeManifestForActivation(
  input: RuntimeManifestSubject & {
    previousSha: string | null;
    /**
     * `'candidate'` (default): forward release — compares the manifest against `input.project`'s
     * current declaration. `'retained'`: rollback to a previously sealed release — verifies the
     * retained release's own manifest, active-registry digest, unit artifacts, journal policies,
     * and application passport without requiring it to match a newer `devkit.config.ts`.
     */
    mode?: 'candidate' | 'retained';
  },
): Promise<ProductionRuntimeManifest | null> {
  const declaration = input.project.runtimeManifest;
  const source = await readProductionRuntimeManifestSource(input.layout);
  const actual =
    source === null
      ? null
      : (() => {
          const parsed: unknown = JSON.parse(source);
          assertSupportedManifestTargetKinds(parsed);
          return ProductionRuntimeManifestSchema.parse(parsed);
        })();
  if (!declaration) {
    if (actual)
      throw new Error('Release contains an undeclared production runtime manifest');
    return null;
  }
  if (!actual || source === null)
    throw new Error('Prepared release is missing its production runtime manifest');
  if (input.mode === 'retained') {
    await assertRetainedRuntimeManifestIntegrity({
      layout: input.layout,
      project: input.project,
      repositoryId: input.repositoryId,
      source,
      actual,
    });
  } else {
    const expected = await expectedProductionRuntimeManifest(input);
    /* The declaration is compared; what the DevKit that prepared the release rendered is the release's. */
    if (!expected || !manifestsEqual(actual, withRecordedRendering(expected, actual))) {
      throw new Error(
        'Production runtime manifest differs from the exact release declaration',
      );
    }
  }
  for (const unit of recordedReleaseUnits(actual)) {
    const artifact = revisionBoundSystemdUnitArtifactPath(
      input.layout.releaseRoot,
      unit.unit,
    );
    const status = await lstatOrNull(artifact);
    if (!status?.isFile()) {
      throw new Error(
        `Revision-bound systemd unit artifact is not a regular file: ${unit.unit}`,
      );
    }
    if (sha256Hex(await readFile(artifact)) !== unit.sha256) {
      throw new Error(`Revision-bound systemd unit artifact differs: ${unit.unit}`);
    }
    if (unit.logPolicySha256 !== null) {
      /* A policy that is not there differs; one that cannot be read is said as it is. */
      const policy = await orNullWhenAbsent(() =>
        readFile(managedJournalPolicyArtifactPath(input.layout.releaseRoot, unit.unit)),
      );
      if (policy === null || sha256Hex(policy) !== unit.logPolicySha256) {
        throw new Error(`Managed journal policy artifact differs: ${unit.unit}`);
      }
    }
  }
  if (actual.managedApplicationRuntime) {
    const identity = await readTextOrNull(
      managedApplicationRuntimeIdentityPath(input.layout),
    );
    if (
      identity !==
      managedApplicationRuntimeIdentityBytes(actual.managedApplicationRuntime)
    ) {
      throw new Error(
        'Managed application runtime runtime identity differs from the exact passport',
      );
    }
  }
  return actual;
}
