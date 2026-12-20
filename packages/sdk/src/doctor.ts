import path from 'node:path';
import { z } from 'zod';
import {
  type ResolvedConsumerGateDeclaration,
  resolveConsumerGateDeclaration,
} from './accountability/default-gate.ts';
import {
  type DependencyStatus,
  inspectSelf,
  loadNpmReleaseContext,
  loadSelf,
} from './accountability/inspect.ts';
import { readConsumerReceiptFile } from './accountability/receipt-read.ts';
import { CONSUMER_GATE_DECLARATION_PATH } from './accountability/schemas.ts';
import { declarationMigrationDoctorCheck } from './doctor-declaration-migration.ts';
import { attestationCheck, layoutChecks } from './doctor-layout-checks.ts';
import { operationalChecks } from './doctor-operational-checks.ts';
import { type OwnerFileCheckOptions, ownerFileCheck } from './doctor-owner-check.ts';
import { prismaDoctorChecks } from './doctor-prisma-check.ts';
import { projectChecks, workspaceChecks } from './doctor-project-checks.ts';
import { installedReleaseChecks } from './doctor-release-checks.ts';
import {
  type ConsumerDoctorResult,
  ConsumerDoctorResultSchema,
  unreadableReason,
} from './doctor-schema.ts';
import {
  discoverNpmDevkitDeclarations,
  type NpmDevkitDiscovery,
} from './installed-npm-declarations.ts';
import { InstalledReleaseRefusal } from './installed-release-refusal.ts';
import {
  inspectLegacyConsumerForms,
  type LegacyConsumerFormFinding,
} from './legacy-consumer-inspect.ts';
import { verifyDevKitSuite } from './suite.ts';

function toLegacyDoctorChecks(
  findings: readonly LegacyConsumerFormFinding[],
): ConsumerDoctorResult['checks'] {
  return findings.map((finding) => ({
    id: 'legacy-preview-form',
    status: 'failed',
    blocking: true,
    detail: `${finding.detail}; migrate with: ${finding.migrationCommand}`,
  }));
}

/**
 * The legacy forms as checks, and what the doctor names next because of them: the migration of the
 * first finding, or the reason the tree could not be inspected. A filesystem failure is a blocking
 * check naming the cause, not a doctor that throws: what cannot be looked at is unknown, never absent.
 */
async function legacyDoctorChecks(root: string): Promise<{
  findings: LegacyConsumerFormFinding[];
  checks: ConsumerDoctorResult['checks'];
  next: string | null;
}> {
  try {
    const findings = await inspectLegacyConsumerForms(root);
    return {
      findings,
      checks: toLegacyDoctorChecks(findings),
      next: findings[0]?.migrationCommand ?? null,
    };
  } catch (cause) {
    if (!(cause instanceof Error && 'code' in cause)) throw cause;
    const detail = `earlier preview forms cannot be inspected: ${cause.message}`;
    const checks: ConsumerDoctorResult['checks'] = [
      { id: 'legacy-preview-form', status: 'failed', blocking: true, detail },
    ];
    return { findings: [], checks, next: detail };
  }
}

/** The optional key as the argument the readers take, so an absent one stays absent. */
function keyOption(publicKeyPem: string | undefined): { publicKeyPem?: string } {
  return publicKeyPem === undefined ? {} : { publicKeyPem };
}

/** The dependency states that make the doctor answer `stale`. */
const STALE_DEPENDENCY_STATES: ReadonlySet<string> = new Set([
  'stale',
  'invalid',
  'needs-update',
]);

/**
 * Says why the doctor answers `stale`: the state comes from the dependency inspection, and
 * without its reasons the headline stands above a list of passed checks with nothing naming it.
 */
function staleDependencyChecks(
  dependencies: ReadonlyArray<DependencyStatus>,
): ConsumerDoctorResult['checks'] {
  return dependencies
    .filter((dependency) => STALE_DEPENDENCY_STATES.has(dependency.state))
    .map((dependency): ConsumerDoctorResult['checks'][number] => ({
      id: 'dependency-state',
      status: 'warning',
      blocking: false,
      detail: `${dependency.name}${dependency.version ? ` ${dependency.version}` : ''} is ${dependency.state}: ${dependency.details.length > 0 ? dependency.details.join('; ') : 'the inspection gave no reason'}`,
    }));
}

function singleDependencyVersion(
  dependencies: ReadonlyArray<{ version: string }>,
): string | null {
  const versions = [
    ...new Set(
      dependencies.map((entry) => entry.version).filter((value) => value !== ''),
    ),
  ];
  return versions.length === 1 ? (versions[0] ?? null) : null;
}

/** Run doctor checks for an npm consumer whose gate declaration cannot be resolved. */
async function doctorNpmWithoutGate(input: {
  root: string;
  nodeRoot?: string;
  ownerFile?: OwnerFileCheckOptions;
  discovery: NpmDevkitDiscovery;
  gateFailure: Exclude<ResolvedConsumerGateDeclaration, { status: 'ok' }>;
  legacyNext: string | null;
  legacyChecks: ConsumerDoctorResult['checks'];
}): Promise<ConsumerDoctorResult> {
  const { root, nodeRoot, ownerFile, discovery, gateFailure, legacyNext, legacyChecks } =
    input;
  const loaded = await loadNpmReleaseContext(root, discovery);
  const checks: ConsumerDoctorResult['checks'] = [
    ...legacyChecks,
    ...(await installedReleaseChecks(root, loaded)),
  ];
  const project = await projectChecks(root, { ...loaded, attestationPath: null });
  checks.push(...project.checks);
  const workspace = await workspaceChecks(root, loaded);
  checks.push(...workspace.checks);
  checks.push(...(await operationalChecks(root, nodeRoot)));
  const declarationMigration = await declarationMigrationDoctorCheck(root);
  if (declarationMigration) checks.push(declarationMigration);
  checks.push(...(await prismaDoctorChecks(root)));
  checks.push(await ownerFileCheck(ownerFile));
  checks.push({
    id: 'gate-declaration',
    status: 'failed',
    blocking: true,
    detail: gateFailure.reason,
  });
  const currentVersion = singleDependencyVersion(loaded.dependencies);
  checks.push(
    ...(await layoutChecks({
      root,
      installRoots: workspace.installRoots,
      rootScripts: workspace.rootScripts,
      loaded,
      currentVersion,
    })),
  );
  const blockingFailure = checks.find(
    (check) => check.blocking && check.status === 'failed',
  );
  return ConsumerDoctorResultSchema.parse({
    schemaVersion: 1,
    state: 'adopted-unverified',
    ready: false,
    currentVersion,
    targetVersion: null,
    checks,
    nextCommand:
      legacyNext ??
      blockingFailure?.detail ??
      `declare the consumer gate in ${CONSUMER_GATE_DECLARATION_PATH}`,
  });
}

/** Read-only adoption and next-update readiness check for one consumer tree. */
export async function doctorConsumer(input: {
  root: string;
  suiteManifestPath?: string;
  /** The key to verify the installed release by; this machine's approved key when absent. */
  publicKeyPem?: string;
  /** The node whose catalog is read; this machine's own when absent. */
  nodeRoot?: string;
  /** Overrides for inspecting the account owner file and macOS `/etc/localtime`. */
  ownerFile?: OwnerFileCheckOptions;
}): Promise<ConsumerDoctorResult> {
  const root = path.resolve(input.root);
  const {
    findings: legacyFindings,
    checks: legacyChecks,
    next: legacyNext,
  } = await legacyDoctorChecks(root);
  const receiptFile = await readConsumerReceiptFile(root);
  let npmDiscovery: NpmDevkitDiscovery | null = null;
  if (receiptFile.status === 'absent' && input.publicKeyPem === undefined) {
    try {
      npmDiscovery = await discoverNpmDevkitDeclarations(root);
    } catch (error) {
      if (!(error instanceof InstalledReleaseRefusal)) throw error;
      return ConsumerDoctorResultSchema.parse({
        schemaVersion: 1,
        state: 'adopted-unverified',
        ready: false,
        currentVersion: null,
        targetVersion: null,
        checks: [
          ...legacyChecks,
          {
            id: 'installed-release',
            status: 'failed',
            blocking: true,
            detail: error.message,
          },
        ],
        nextCommand: legacyNext ?? error.message,
      });
    }
    if (npmDiscovery.status === 'declared') {
      const gateResolution = await resolveConsumerGateDeclaration(root);
      if (gateResolution.status !== 'ok') {
        return await doctorNpmWithoutGate({
          root,
          nodeRoot: input.nodeRoot,
          ownerFile: input.ownerFile,
          discovery: npmDiscovery,
          gateFailure: gateResolution,
          legacyNext,
          legacyChecks,
        });
      }
    }
  }
  if (receiptFile.status !== 'ok' && npmDiscovery?.status !== 'declared') {
    const receiptCheck: ConsumerDoctorResult['checks'][number] = {
      id: 'receipt',
      status: 'failed',
      blocking: true,
      detail:
        receiptFile.status === 'absent'
          ? '.devkit/dependencies.json is missing'
          : `.devkit/dependencies.json cannot be read (${unreadableReason(receiptFile.cause)}), so whether it is adopted is unknown`,
    };
    return ConsumerDoctorResultSchema.parse({
      schemaVersion: 1,
      state:
        legacyFindings.length > 0 && npmDiscovery?.status === 'file-only'
          ? 'adopted-unverified'
          : 'not-adopted',
      ready: false,
      currentVersion: null,
      targetVersion: null,
      checks: [...legacyChecks, receiptCheck],
      nextCommand: legacyNext ?? 'follow the StitchDevKit consumer adoption checklist',
    });
  }

  if (receiptFile.status === 'ok') {
    const layout = z
      .looseObject({ schemaVersion: z.number() })
      .safeParse(receiptFile.value);
    if (!layout.success || layout.data.schemaVersion !== 6) {
      return ConsumerDoctorResultSchema.parse({
        schemaVersion: 1,
        state: 'adopted-unverified',
        ready: false,
        currentVersion: null,
        targetVersion: null,
        checks: [
          ...legacyChecks,
          {
            id: 'receipt-layout',
            status: 'failed',
            blocking: true,
            detail: layout.success
              ? `.devkit/dependencies.json is schema ${layout.data.schemaVersion}; the current layout is schema 6, written by the consumer update`
              : '.devkit/dependencies.json is not a receipt',
          },
        ],
        nextCommand: legacyNext ?? `devkit consumer-update ${root}`,
      });
    }
    const gateResolution = await resolveConsumerGateDeclaration(root);
    if (gateResolution.status !== 'ok') {
      return ConsumerDoctorResultSchema.parse({
        schemaVersion: 1,
        state: 'adopted-unverified',
        ready: false,
        currentVersion: null,
        targetVersion: null,
        checks: [
          ...legacyChecks,
          {
            id: 'gate-declaration',
            status: 'failed',
            blocking: true,
            detail: gateResolution.reason,
          },
        ],
        nextCommand: legacyNext ?? gateResolution.reason,
      });
    }
  }
  const loaded = await loadSelf(root, keyOption(input.publicKeyPem));
  const checks: ConsumerDoctorResult['checks'] = [
    ...legacyChecks,
    ...(await installedReleaseChecks(root, loaded)),
  ];
  const project = await projectChecks(root, loaded);
  checks.push(...project.checks);
  const workspace = await workspaceChecks(root, loaded);
  checks.push(...workspace.checks);
  checks.push(...(await operationalChecks(root, input.nodeRoot)));
  checks.push(...(await prismaDoctorChecks(root)));
  const declarationMigration = await declarationMigrationDoctorCheck(root);
  if (declarationMigration) checks.push(declarationMigration);
  checks.push(await ownerFileCheck(input.ownerFile));
  checks.push(await attestationCheck(root, loaded.attestationPath));

  const inspection = await inspectSelf({ root, ...keyOption(input.publicKeyPem) });
  checks.push(...staleDependencyChecks(inspection.dependencies));
  const currentVersion = singleDependencyVersion(loaded.dependencies);
  checks.push(
    ...(await layoutChecks({
      root,
      installRoots: workspace.installRoots,
      rootScripts: workspace.rootScripts,
      loaded,
      currentVersion,
    })),
  );
  const target = input.suiteManifestPath
    ? await verifyDevKitSuite(input.suiteManifestPath)
    : null;
  if (target) {
    checks.push({
      id: 'suite',
      status: 'passed',
      blocking: true,
      detail: `suite ${target.version} (${target.suiteDigest}) is intact`,
    });
  }

  const structurallyReady = checks.every(
    (check) => !check.blocking || check.status !== 'failed',
  );
  const fullyCompliant = checks.every((check) => check.status !== 'failed');
  const dependencyStates = inspection.dependencies.map((entry) => entry.state);
  const allVerified = dependencyStates.every((state) => state === 'verified');
  const anyStale = dependencyStates.some((state) => STALE_DEPENDENCY_STATES.has(state));
  const anyInvalid = dependencyStates.some((state) => state === 'invalid');
  const updateAvailable =
    target !== null && currentVersion !== null && target.version !== currentVersion;
  const state =
    updateAvailable && structurallyReady && !anyInvalid
      ? 'ready-for-update'
      : anyStale
        ? 'stale'
        : allVerified && fullyCompliant
          ? 'verified'
          : 'adopted-unverified';
  /*
   * A structural refusal comes first. Sending an operator to the verify script
   * while a blocking check refuses is an instruction that cannot succeed: the
   * verifier does not untrack a file or create a missing lockfile, so the loop
   * repeats until someone reads the check detail instead.
   */
  const blockingFailure = checks.find(
    (check) => check.blocking && check.status === 'failed',
  );
  const nextCommand = blockingFailure
    ? blockingFailure.id === 'legacy-preview-form'
      ? (legacyNext ?? blockingFailure.detail)
      : blockingFailure.detail
    : state === 'ready-for-update'
      ? `bun run consumer:update ${root} --suite ${path.resolve(input.suiteManifestPath ?? '')} --dry-run`
      : state === 'verified'
        ? null
        : (project.nextStep ??
          (workspace.verifyScript
            ? `bun run ${workspace.verifyScript}`
            : 'add a root verification script that invokes verifySelf'));
  return ConsumerDoctorResultSchema.parse({
    schemaVersion: 1,
    state,
    ready: state === 'verified' || state === 'ready-for-update',
    currentVersion,
    targetVersion: target?.version ?? null,
    checks,
    nextCommand,
  });
}
