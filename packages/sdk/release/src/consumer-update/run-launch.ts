import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createWireClient } from '@stitchwire/client';
import {
  defaultConsumerInstallDeclaration,
  invalidGateDeclarationMessage,
  missingGateDeclarationMessage,
} from '../../../src/consumer-update/install.ts';
import {
  readOriginHostLabel,
  readOriginIssuerNode,
} from '../../../src/consumer-update/origin-host.ts';
import { deliverConsumerUpdateAdmission } from '../../../src/consumer-update/owner-admission.ts';
import {
  createConsumerUpdateLaunch,
  prepareConsumerUpdateTarget,
} from '../../../src/consumer-update/owner-launch.ts';
import {
  readConsumerUpdateLease,
  readInstalledConsumerUpdateController,
} from '../../../src/consumer-update/owner-state.ts';
import { inspectConsumerUpdateAdoptionRequirement } from '../../../src/consumer-update/transaction.ts';
import type { readConsumerSuiteIdentity } from '../../../src/consumer-update/update-target.ts';
import { readHostAppsProfile } from '../host-apps/profile.ts';
import { createFittingWireClient } from '../node/service/wire-client-socket.ts';
import { assertMayCallAnotherNode } from '../node/zone.ts';
import {
  ConsumerUpdateAdmissionRefusal,
  createConsumerUpdateAuthorityClient,
} from './authority-client.ts';
import { CONSUMER_UPDATE_AUTHORITY_TIMEOUT_MS } from './authority-policy.ts';
import { readConsumerChanges } from './breaking-changes.ts';
import { startConsumerUpdateChild } from './child.ts';
import { readConsumerInstallDeclaration } from './install-declaration.ts';
import { issuerRefusalDetail } from './issuer-refusal.ts';
import type { ConsumerUpdateRunResult } from './run-contract.ts';
import {
  type ConsumerUpdateRun,
  type ConsumerUpdateWire,
  runResult,
} from './run-state.ts';
import { ConsumerUpdateWorkerRefusal } from './worker-refusal.ts';

/** What the consumer root holds of a suite before the run, read once for the whole run. */
type InstalledSuite = Awaited<ReturnType<typeof readConsumerSuiteIdentity>>;

const ADMISSION_DEADLINE_MS = 180_000;
/** How long a retryable refusal of the issuer is waited out before it is asked again. */
const ADMISSION_RETRY_MS = 2_000;

/** A pause the run's cancellation ends at once. */
export function admissionPause(ms: number, signal?: AbortSignal): Promise<void> {
  return sleep(ms, undefined, signal ? { signal } : {});
}

/**
 * The Wire node that issues authority for an update: the one the operator named, else the one written
 * beside the machine's origin profile, else this machine's own node.
 */
export function consumerUpdateIssuer(input: {
  named: string | null;
  profile: string | null;
  own: string;
}): string {
  return input.named ?? input.profile ?? input.own;
}

/**
 * A first installation in a repository that declares no gates to verify it by, or declares them in
 * a file this DevKit cannot read, answered as an update of such a repository is —
 * `adoption-required`, with what repairs it — and at once: before a target is prepared, a launch
 * written or an issuer asked.
 */
export async function firstInstallationWithoutGates(
  run: ConsumerUpdateRun,
  installed: InstalledSuite,
): Promise<ConsumerUpdateRunResult | null> {
  if (installed.status !== 'absent') return null;
  const requirement = await inspectConsumerUpdateAdoptionRequirement(run.consumerRoot);
  if (requirement === null) return null;
  return runResult(
    run,
    'adoption-required',
    requirement.requirement === 'missing-gate-declaration'
      ? await missingGateDeclarationMessage(run.consumerRoot)
      : invalidGateDeclarationMessage(run.consumerRoot),
    requirement,
  );
}

/** A preview: the target is prepared and its updater runs dry, without any issuer. */
export async function launchPreview(
  run: ConsumerUpdateRun,
  installed: InstalledSuite,
): Promise<void> {
  const { input, request } = run;
  /* A first installation the operator declares no ownership for owns the root `package.json`. */
  const defaultInstall = request.install === undefined && installed.status === 'absent';
  const controller = await (
    input.readController ?? readInstalledConsumerUpdateController
  )();
  const target = await (input.prepare ?? prepareConsumerUpdateTarget)({
    root: run.consumerRoot,
    ...(request.version ? { version: request.version } : {}),
  });
  run.release = async () => {
    await target.scratch.release();
    await target.suiteScratch.release();
  };
  run.consumerRoot = target.consumerRoot;
  run.suite = {
    version: target.suite.version,
    sourceSha: target.suite.sourceSha,
    suiteDigest: target.suite.suiteDigest,
  };
  run.changes = await readConsumerChanges({
    packageRoot: target.updaterRoot,
    installed: target.installedVersion,
    target: target.suite.version,
  });
  input.signal?.throwIfAborted();
  /* The updater reads a declaration from a file; the default is written into the preview's scratch. */
  const defaultInstallFile = defaultInstall
    ? path.join(target.scratch.root, 'default-install.json')
    : null;
  if (defaultInstallFile)
    await writeFile(
      defaultInstallFile,
      JSON.stringify(defaultConsumerInstallDeclaration()),
    );
  const installFile = request.install
    ? path.resolve(request.install)
    : defaultInstallFile;
  run.child = await (input.spawn ?? startConsumerUpdateChild)({
    cwd: run.consumerRoot,
    ...(input.signal ? { signal: input.signal } : {}),
    argv: [
      controller.workerExecutable,
      target.updaterPath,
      run.consumerRoot,
      '--tag',
      `v${run.suite.version}`,
      '--staging',
      target.staging,
      '--dry-run',
      '--json',
      ...(installFile ? ['--install', installFile] : []),
      ...(request.align ? ['--align'] : []),
    ],
  });
}

/** Open the Wire connection the node's profile declares. */
async function connectToNodeWire(run: ConsumerUpdateRun): Promise<ConsumerUpdateWire> {
  const { input } = run;
  const profile = await (input.readProfile ?? readHostAppsProfile)({});
  const transport = profile.releaseLifecycleTransport;
  if (!transport || !('socketPath' in transport))
    throw new Error(
      'consumer-update-wire-undeclared: native host profile must declare a local Wire library socket',
    );
  return createFittingWireClient(
    {
      socketPath: transport.socketPath,
      timeoutMs: CONSUMER_UPDATE_AUTHORITY_TIMEOUT_MS,
      openTimeoutMs: 5000,
      maxResponseBytes: 262_144,
      maxFrameBytes: 262_144,
      maxConcurrentRequests: 1,
    },
    'consumer-update-wire',
    input.wire ?? createWireClient,
  );
}

/** What the operator reads when the issuer is asked again: its refusal, and that it is asked again. */
function askingAgain(refusal: ConsumerUpdateAdmissionRefusal): string {
  return `${refusal.message}; asking the issuer again`;
}

/** Wait for the worker to ask for admission, ask the issuer for it, and hand it over. */
async function admitWorker(
  run: ConsumerUpdateRun,
  worker: NonNullable<ConsumerUpdateRun['child']>,
  wire: ConsumerUpdateWire,
  launchId: string,
  who: { issuerTarget: string; selfNode: string; visibleNodes: readonly string[] },
): Promise<void> {
  const { input } = run;
  const issuer = createConsumerUpdateAuthorityClient({
    client: wire,
    target: who.issuerTarget,
  });
  const deadline = Date.now() + ADMISSION_DEADLINE_MS;
  /* Each refusal a retry clears is said once, however many times it is asked again. */
  const said = new Set<string>();
  let workerExited = false;
  void worker.exited.then(() => {
    workerExited = true;
  });
  for (;;) {
    input.signal?.throwIfAborted();
    if (workerExited) throw new ConsumerUpdateWorkerRefusal('exited-before-admission');
    if (Date.now() >= deadline) throw new Error('consumer-update-admission-deadline');
    const lease = await (input.readLease ?? readConsumerUpdateLease)(launchId);
    if (lease?.phase === 'awaiting-admission') {
      const admission = await issuer
        .issue(
          { leaseId: lease.leaseId, generation: lease.generation, nonce: lease.nonce },
          input.signal,
        )
        .catch(async (cause: unknown) => {
          /* A refusal the issuer says a retry clears is asked again while the deadline holds. */
          if (
            cause instanceof ConsumerUpdateAdmissionRefusal &&
            cause.retryable &&
            cause.code !== null &&
            Date.now() + ADMISSION_RETRY_MS < deadline
          ) {
            if (!said.has(cause.code)) input.onDiagnostic?.(askingAgain(cause));
            said.add(cause.code);
            return null;
          }
          const explained = issuerRefusalDetail(cause, {
            issuer: who.issuerTarget,
            selfNode: who.selfNode,
            visibleNodes: who.visibleNodes,
            // tolerates: an origin profile or receipt that cannot be read; the label only names a host in the refusal, which stands without it.
            originHost: await (input.readOriginHost ?? readOriginHostLabel)().catch(
              () => null,
            ),
          });
          throw explained === null ? cause : new Error(explained, { cause });
        });
      input.signal?.throwIfAborted();
      if (admission === null) {
        await (input.pause ?? admissionPause)(ADMISSION_RETRY_MS, input.signal);
        continue;
      }
      await (input.deliver ?? deliverConsumerUpdateAdmission)({
        leaseId: lease.leaseId,
        generation: lease.generation,
        nonce: lease.nonce,
        ...admission,
      });
      return;
    }
    if (lease && ['completed', 'refused'].includes(lease.phase))
      throw new ConsumerUpdateWorkerRefusal('terminal-before-admission', lease.phase);
    await Bun.sleep(50);
  }
}

/** An applied update: launched through the issuer's authority and admitted by it. */
export async function launchApplied(
  run: ConsumerUpdateRun,
  before: InstalledSuite,
): Promise<void> {
  const { input, request } = run;
  const profileIssuer = request.issuer
    ? null
    : await (input.readOriginIssuer ?? readOriginIssuerNode)();
  const wire = await connectToNodeWire(run);
  run.wire = wire;
  const identity = await wire.status(input.signal ? { signal: input.signal } : {});
  const issuerTarget = consumerUpdateIssuer({
    named: request.issuer ?? null,
    profile: profileIssuer,
    own: identity.nodeId,
  });
  run.issuerNode = issuerTarget;
  if (issuerTarget !== identity.nodeId)
    await assertMayCallAnotherNode({
      operation: 'consumer-update',
      ...(input.readZone ? { readZone: input.readZone } : {}),
    });
  const controller = await (
    input.readController ?? readInstalledConsumerUpdateController
  )();
  const launch = await (input.createLaunch ?? createConsumerUpdateLaunch)({
    root: run.consumerRoot,
    issuerNode: issuerTarget,
    ...(request.align ? { align: true } : {}),
    ...(request.version ? { version: request.version } : {}),
    nodeId: identity.nodeId,
    controllerExecutable: controller.executable,
    ...(request.install
      ? { install: await readConsumerInstallDeclaration(request.install) }
      : before.status === 'absent'
        ? { install: defaultConsumerInstallDeclaration() }
        : {}),
  });
  const launchId = launch.intent.launchId;
  run.launchId = launchId;
  run.release = launch.release;
  run.consumerRoot = launch.intent.consumerRoot;
  run.suite = launch.intent.suite;
  /* The verified target the worker runs from is the package whose register describes the way. */
  /* A receipt that cannot name the installed version has no route to describe. */
  if (before.status === 'installed' || before.status === 'absent')
    run.changes = await readConsumerChanges({
      packageRoot: launch.intent.updaterRoot,
      installed: before.status === 'installed' ? before.version : null,
      target: launch.intent.suite.version,
    });
  input.signal?.throwIfAborted();
  const worker = await (input.spawn ?? startConsumerUpdateChild)({
    argv: launch.argv,
    cwd: run.consumerRoot,
  });
  run.child = worker;
  await admitWorker(run, worker, wire, launchId, {
    issuerTarget,
    selfNode: identity.nodeId,
    visibleNodes: (identity.nodes ?? []).map((node) => node.nodeId),
  });
}
