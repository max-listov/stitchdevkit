import { randomUUID } from 'node:crypto';
import { cp, readFile, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { probeProcessOwner } from 'stitchkit/process';
import { z } from 'zod';
import { ReleaseOriginEvidenceSchema } from '../release-origin-contract.ts';
import { releaseOriginKeyId } from '../release-origin-identity.ts';
import { readReleaseOrigin } from '../release-origin-read.ts';
import { acquireRunScratch } from '../run-scratch.ts';
import { shellQuote } from '../shell-quote.ts';
import { SuiteVerificationResultSchema } from '../suite.ts';
import { extractTargetUpdater } from './bootstrap.ts';
import { LAUNCH_VALIDITY_MS } from './budgets.ts';
import { fetchSuite } from './fetch.ts';
import {
  type ConsumerInstallDeclaration,
  ConsumerInstallDeclarationSchema,
} from './install.ts';
import { readConsumerOriginProfile } from './origin-profile.ts';
import {
  type ConsumerUpdateLaunchIntent,
  ConsumerUpdateLaunchIntentSchema,
} from './owner-contract.ts';
import { assertSupportedControllerInvocation } from './owner-invocation.ts';
import { consumerProcessInstance, readNativeConsumerProcess } from './owner-native.ts';
import {
  assertTargetReadsConsumer,
  consumerTooOldRefusal,
  ownerProtocolOf,
  readArchiveOwnerDeclaration,
  unsupportedOwnerProtocolRefusal,
} from './owner-protocol.ts';
import { reapDeadConsumerUpdateLaunches } from './owner-reap.ts';
import {
  admissionRecord,
  type ConsumerUpdateOwnerContext,
  consumerUpdateOwnerDirectory,
  establishConsumerUpdatePolicy,
  launchRecord,
  leaseRecord,
  ownerFileIdentity,
  readConsumerUpdateLease,
  readInstalledConsumerUpdateController,
  removeOwnerRecord,
  targetRecord,
  writeOwnerRecord,
} from './owner-state.ts';
import {
  classifyUpdateTarget,
  describeDowngradeRefusal,
  readConsumerSuiteIdentity,
} from './update-target.ts';
import { consumerUpdaterRuntimeDigest } from './updater-runtime-digest.ts';

export const ConsumerUpdateTargetRecordSchema = z.strictObject({
  schema: z.literal('consumer-update-owner-target/v1'),
  launchId: z.uuid(),
  manifestPath: z.string().startsWith('/'),
  staging: z.string().startsWith('/'),
  origin: ReleaseOriginEvidenceSchema,
  suite: SuiteVerificationResultSchema,
  /** The controller-supplied ownership declaration of a first adoption; absent for an update. */
  install: ConsumerInstallDeclarationSchema.optional(),
  /** Whether the operator asked for the manifests to be aligned with the suite's pins. */
  align: z.boolean().optional(),
});

/** Select and verify from the machine's approved signed origin, before target code can execute. */
export async function prepareConsumerUpdateTarget(
  input: { root: string; version?: string },
  context: ConsumerUpdateOwnerContext = {},
) {
  const consumerRoot = await realpath(path.resolve(input.root));
  await ownerFileIdentity(consumerRoot, true);
  const profile = await readConsumerOriginProfile(context.profileInput);
  if (profile.status !== 'installed')
    throw new Error(
      profile.status === 'corrupt'
        ? `Consumer update signed origin profile is corrupt (${profile.detail} at ${profile.profilePath})`
        : "Consumer update requires this machine's independently approved signed origin profile (or configure public signed GitHub Releases via `devkit source --github-releases max-listov/stitchdevkit`)",
    );
  const origin = await readReleaseOrigin({
    originRoot: profile.profile.originRoot,
    publicKeyPem: profile.publicKeyPem,
    ...(input.version ? { version: input.version } : {}),
  });
  if (origin.status !== 'ok')
    throw new Error(`Consumer update approved signed origin refused: ${origin.status}`);
  const tag = `v${origin.manifest.version}`;
  const installed = await readConsumerSuiteIdentity(consumerRoot);
  if (installed.status === 'corrupt')
    throw new Error(`Consumer update installation corrupt: ${installed.detail}`);
  if (installed.status === 'unavailable')
    throw new Error(`Consumer update installation unavailable: ${installed.detail}`, {
      cause: installed.cause,
    });
  /* An unreadable layout has no version with which to enforce the downgrade fence. */
  if (installed.status === 'too-old')
    throw new Error(consumerTooOldRefusal(installed.version));
  const installedVersion = installed.status === 'installed' ? installed.version : null;
  const resolution = {
    tag,
    version: tag.slice(1),
    provenance: 'signed-origin',
    defaultOrigin: 'installed',
    originRoot: profile.profile.originRoot,
    publicKeyPem: profile.publicKeyPem,
    detail: null,
  } satisfies Parameters<typeof classifyUpdateTarget>[0]['resolution'];
  const verdict = classifyUpdateTarget({
    installedVersion,
    resolution,
    downgradeIntent: false,
  });
  if (verdict.status === 'downgrade-refused') {
    /* A version the operator named is not what the channel offers; the refusal says both. */
    const newest = input.version
      ? await readReleaseOrigin({
          originRoot: profile.profile.originRoot,
          publicKeyPem: profile.publicKeyPem,
        })
      : origin;
    throw new Error(
      describeDowngradeRefusal({
        ...verdict,
        requested: input.version !== undefined,
        channelVersion: newest.status === 'ok' ? newest.manifest.version : null,
      }),
    );
  }
  /*
   * Whether the target's updater reads this consumer is the target's own fact, not the controller's.
   * A release the frozen record covers answers before anything is fetched; a later one declares it
   * in its signed manifest, and is judged as soon as that is extracted, still before any owner state.
   */
  const early = ownerProtocolOf({ version: origin.manifest.version });
  if (early === null)
    throw new Error(unsupportedOwnerProtocolRefusal(origin.manifest.version));
  if (early !== 'declared-in-archive') assertTargetReadsConsumer(early, installedVersion);
  /*
   * The fetched suite is this run's own: it lives in the run scratch root, beside the extraction,
   * and the caller releases it with the launch (the worker reads it until it settles). It used to
   * be a digest-named directory straight in the shared temporary directory that nothing removed;
   * a second run re-fetches instead of finding it, which costs one local copy.
   */
  const suiteScratch = await acquireRunScratch({ prefix: 'consumer-suite' });
  let extracted: Awaited<ReturnType<typeof extractTargetUpdater>> | undefined;
  try {
    const fetched = await fetchSuite({
      tag,
      originRoot: profile.profile.originRoot,
      publicKeyPem: profile.publicKeyPem,
      expectedSuiteDigest: origin.manifest.suiteDigest,
      staging: path.join(suiteScratch.root, 'suite'),
    });
    extracted = await extractTargetUpdater({
      staging: fetched.staging,
      suite: fetched.suite,
    });
    const updaterRoot = path.join(extracted.scratch.root, 'package');
    const contract = ownerProtocolOf({
      version: origin.manifest.version,
      archive: await readArchiveOwnerDeclaration(updaterRoot),
    });
    if (contract === null || contract === 'declared-in-archive')
      throw new Error(unsupportedOwnerProtocolRefusal(origin.manifest.version));
    assertTargetReadsConsumer(contract, installedVersion);
    const updaterDigest = await consumerUpdaterRuntimeDigest(updaterRoot);
    return {
      ...fetched,
      ...extracted,
      suiteScratch,
      consumerRoot,
      installedVersion,
      updaterRoot,
      updaterDigest,
      originKeyId: releaseOriginKeyId(profile.publicKeyPem),
    };
  } catch (error) {
    await extracted?.scratch.release();
    await suiteScratch.release();
    throw error;
  }
}

export async function createConsumerUpdateLaunch(
  input: {
    root: string;
    issuerNode: string;
    nodeId: string;
    controllerExecutable?: string;
    /** Declares what a first adoption owns; an update takes its ownership from the installed receipt. */
    install?: ConsumerInstallDeclaration;
    align?: boolean;
    /** The release to update to; the one the machine's origin serves when absent. */
    version?: string;
  },
  context: ConsumerUpdateOwnerContext = {},
) {
  /*
   * A root that never adopted a suite has nothing to update, and a launch would write owner
   * state before learning that. It is refused first, naming the step that adopts.
   */
  if (!input.install) {
    const root = path.resolve(input.root);
    if ((await readConsumerSuiteIdentity(root)).status === 'absent')
      throw new Error(
        `consumer-update-not-adopted: ${root} has no .devkit/dependencies.json; adopt the suite first with \`devkit consumer-update ${shellQuote(root)}\` (one installation boundary at the root) or \`--install <declaration.json>\` (several)`,
      );
  }
  const controller = await readInstalledConsumerUpdateController(context);
  const observed = await readNativeConsumerProcess(process.pid);
  if (
    observed.executable !== controller.executable ||
    (input.controllerExecutable &&
      (await realpath(input.controllerExecutable)) !== controller.executable)
  )
    throw new Error(
      'Consumer update launch requires the independently installed native controller',
    );
  const reaped = await reapDeadConsumerUpdateLaunches(context);
  for (const { launchId, reason, phase, crashRecord } of reaped.reaped) {
    console.error(
      `consumer-update released launch ${launchId}: ${reason}${phase ? `, last phase ${phase}` : ''}`,
    );
    if (crashRecord)
      console.error(
        `consumer-update WARNING: the worker of launch ${launchId} died while changing the consumer tree, so it may be partially updated. Its lease is kept in ${crashRecord}. This update plans from the tree as it is; inspect it with devkit-verify afterwards.`,
      );
  }
  for (const { launchId, cause } of reaped.unverifiable)
    console.error(`consumer-update kept launch ${launchId}: state unverifiable`, cause);
  const prepared = await prepareConsumerUpdateTarget(input, context);
  const launchId = randomUUID();
  const runtimeDirectory = path.join(
    consumerUpdateOwnerDirectory(context),
    `${launchId}.runtime`,
  );
  try {
    await assertSupportedControllerInvocation(
      observed,
      prepared.consumerRoot,
      input.issuerNode,
    );
    const updaterRoot = path.join(runtimeDirectory, 'package');
    await cp(prepared.updaterRoot, updaterRoot, {
      recursive: true,
      errorOnExist: true,
      force: false,
    });
    const updaterPath = path.join(
      updaterRoot,
      path.relative(prepared.updaterRoot, prepared.updaterPath),
    );
    if ((await consumerUpdaterRuntimeDigest(updaterRoot)) !== prepared.updaterDigest)
      throw new Error('Consumer update native runtime copy changed bytes');
    await prepared.scratch.release();
    const createdAt = Date.now();
    const intent = ConsumerUpdateLaunchIntentSchema.parse({
      schema: 'consumer-update-launch/v1',
      launchId,
      nodeId: input.nodeId,
      consumerRoot: prepared.consumerRoot,
      rootIdentity: await ownerFileIdentity(prepared.consumerRoot, true),
      updaterRoot,
      updaterPath,
      updaterDigest: prepared.updaterDigest,
      workerExecutable: controller.workerExecutable,
      workerExecutableDigest: controller.workerExecutableDigest,
      suite: {
        version: prepared.suite.version,
        sourceSha: prepared.suite.sourceSha,
        suiteDigest: prepared.suite.suiteDigest,
      },
      issuerNode: input.issuerNode,
      originKeyId: prepared.originKeyId,
      controller: await consumerProcessInstance(process.pid),
      controllerExecutable: controller.executable,
      controllerExecutableDigest: controller.digest,
      controllerArgv: observed.argv,
      controllerCwd: observed.cwd,
      createdAt: new Date(createdAt).toISOString(),
      expiresAt: new Date(createdAt + LAUNCH_VALIDITY_MS).toISOString(),
    });
    await establishConsumerUpdatePolicy(intent, context);
    await writeOwnerRecord(
      targetRecord(intent.launchId),
      ConsumerUpdateTargetRecordSchema.parse({
        schema: 'consumer-update-owner-target/v1',
        launchId: intent.launchId,
        manifestPath: prepared.manifestPath,
        staging: prepared.staging,
        origin: prepared.origin,
        suite: prepared.suite,
        ...(input.install ? { install: input.install } : {}),
        ...(input.align ? { align: true } : {}),
      }),
      context,
      false,
    );
    await writeOwnerRecord(launchRecord(intent.launchId), intent, context, false);
    return {
      intent,
      staging: prepared.staging,
      updaterPath,
      argv: [
        intent.workerExecutable,
        intent.updaterPath,
        intent.consumerRoot,
        '--owner-launch',
        intent.launchId,
        '--json',
      ],
      async release() {
        const lease = await readConsumerUpdateLease(launchId, context);
        if (
          lease &&
          (await probeProcessOwner(lease.worker.pid, lease.worker.instance)).liveness !==
            'gone'
        )
          throw new Error(
            'Consumer update native runtime retained until worker settlement',
          );
        if (lease && lease.phase !== 'completed' && lease.phase !== 'refused')
          throw new Error(
            'Consumer update worker exited before known settlement; native runtime and owner records retained',
          );
        await rm(runtimeDirectory, { recursive: true, force: true });
        await prepared.suiteScratch.release();
        for (const record of [
          launchRecord(launchId),
          targetRecord(launchId),
          admissionRecord(launchId),
          `${launchId}.cancel.json`,
          leaseRecord(launchId),
        ]) {
          await removeOwnerRecord(record, context);
        }
      },
    };
  } catch (error) {
    await prepared.scratch.release();
    await prepared.suiteScratch.release();
    await rm(runtimeDirectory, { recursive: true, force: true });
    throw error;
  }
}

/** Declared entrypoint and complete runtime agree with the signed target extraction. */
export async function assertConsumerUpdaterEntrypoint(
  intent: ConsumerUpdateLaunchIntent,
): Promise<void> {
  const metadata = z
    .object({ entrypoints: z.object({ update: z.string() }) })
    .parse(
      JSON.parse(await readFile(path.join(intent.updaterRoot, 'package.json'), 'utf8')),
    );
  const declared = path.resolve(intent.updaterRoot, metadata.entrypoints.update);
  if (
    declared !== intent.updaterPath ||
    !declared.startsWith(`${intent.updaterRoot}${path.sep}`) ||
    (await consumerUpdaterRuntimeDigest(intent.updaterRoot)) !== intent.updaterDigest
  )
    throw new Error(
      'Consumer updater exact declared entrypoint or runtime digest refused',
    );
}
