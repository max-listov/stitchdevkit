import path from 'node:path';
import { z } from 'zod';
import { inspectSelf, loadSelf } from './accountability/inspect.ts';
import { readConsumerReceiptFile } from './accountability/receipt-read.ts';
import {
  attestationCheck,
  layoutChecks,
  operationalChecks,
} from './doctor-operational-checks.ts';
import { projectChecks, workspaceChecks } from './doctor-project-checks.ts';
import { installedReleaseChecks } from './doctor-release-checks.ts';
import {
  type ConsumerDoctorResult,
  ConsumerDoctorResultSchema,
  unreadableReason,
} from './doctor-schema.ts';
import { verifyDevKitSuite } from './suite.ts';

/** The optional key as the argument the readers take, so an absent one stays absent. */
function keyOption(publicKeyPem: string | undefined): { publicKeyPem?: string } {
  return publicKeyPem === undefined ? {} : { publicKeyPem };
}

/** Read-only adoption and next-update readiness check for one consumer tree. */
export async function doctorConsumer(input: {
  root: string;
  suiteManifestPath?: string;
  /** The key to verify the installed release by; this machine's approved key when absent. */
  publicKeyPem?: string;
  /** The node whose catalog is read; this machine's own when absent. */
  nodeRoot?: string;
}): Promise<ConsumerDoctorResult> {
  const root = path.resolve(input.root);
  const receiptFile = await readConsumerReceiptFile(root);
  if (receiptFile.status !== 'ok') {
    return ConsumerDoctorResultSchema.parse({
      schemaVersion: 1,
      state: 'not-adopted',
      ready: false,
      currentVersion: null,
      targetVersion: null,
      checks: [
        {
          id: 'receipt',
          status: 'failed',
          blocking: true,
          detail:
            receiptFile.status === 'absent'
              ? '.devkit/dependencies.json is missing'
              : `.devkit/dependencies.json cannot be read (${unreadableReason(receiptFile.cause)}), so whether it is adopted is unknown`,
        },
      ],
      nextCommand: 'follow the StitchDevKit consumer adoption checklist',
    });
  }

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
        {
          id: 'receipt-layout',
          status: 'failed',
          blocking: true,
          detail: layout.success
            ? `.devkit/dependencies.json is schema ${layout.data.schemaVersion}; the current layout is schema 6, written by the consumer update`
            : '.devkit/dependencies.json is not a receipt',
        },
      ],
      nextCommand: `devkit consumer-update ${root}`,
    });
  }
  const loaded = await loadSelf(root, keyOption(input.publicKeyPem));
  const checks: ConsumerDoctorResult['checks'] = [
    ...(await installedReleaseChecks(root, loaded)),
  ];
  const project = await projectChecks(root, loaded);
  checks.push(...project.checks);
  const workspace = await workspaceChecks(root, loaded);
  checks.push(...workspace.checks);
  checks.push(...(await operationalChecks(root, input.nodeRoot)));
  checks.push(await attestationCheck(root, loaded.attestationPath));

  const inspection = await inspectSelf({ root, ...keyOption(input.publicKeyPem) });
  const versions = [...new Set(loaded.dependencies.map((entry) => entry.version))];
  const currentVersion = versions.length === 1 ? (versions[0] ?? null) : null;

  /*
   * The release boundary is whichever managed install root is not the consumer
   * root — derived from the receipt rather than assumed, so no directory name
   * of any consumer appears here. A consumer that installs everything in one
   * boundary has no separate release layout to inspect.
   */
  if (workspace.installRoots.some((installRoot) => installRoot !== root))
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
    (check) => !check.blocking || check.status === 'passed',
  );
  const fullyCompliant = checks.every((check) => check.status === 'passed');
  const dependencyStates = inspection.dependencies.map((entry) => entry.state);
  const allVerified = dependencyStates.every((state) => state === 'verified');
  const anyStale = dependencyStates.some((state) =>
    ['stale', 'invalid', 'needs-update'].includes(state),
  );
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
    ? blockingFailure.detail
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
