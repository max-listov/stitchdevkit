import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { ReleaseVersionSchema } from '../release-version.ts';
import { compareSemanticVersions } from '../semantic-version.ts';

/**
 * The oldest release a consumer may run and still be updated by this one; everything before it
 * updates first. It is the `readsConsumersFrom` this release declares in its own manifest.
 */
export const MINIMUM_CONSUMER_RELEASE = '0.295.0';

/**
 * How a controller and the worker of a target release talk about one native owner. The proof the
 * controller measures is read by the worker's strict reader, so its form is part of the target,
 * and a release declares it in its signed manifest. `v2` (`consumer-update-owner-proof/v2`) is the
 * form of every release from 0.239.0 on; a release that changes the form adds its name here.
 */
const OwnerProtocolSchema = z.enum(['v2']);
export type OwnerProtocol = z.infer<typeof OwnerProtocolSchema>;

/**
 * What a release says about its own updater in the signed `package.json` of its archive:
 * the protocol its worker speaks and the oldest consumer release its reader accepts.
 */
export const ConsumerUpdateDeclarationSchema = z.strictObject({
  ownerProtocol: OwnerProtocolSchema,
  readsConsumersFrom: ReleaseVersionSchema,
});
export type ConsumerUpdateDeclaration = z.infer<typeof ConsumerUpdateDeclarationSchema>;

/** The first release whose signed manifest declares its owner protocol; nothing older is a target. */
const FIRST_DECLARING_RELEASE = '0.239.0';

/**
 * The target release's contract, or `null` when this controller has no worker protocol for it.
 *
 * A target is its version, plus `archive` once the declaration of its signed `package.json` has
 * been read (`declaration` is `undefined` when the manifest carries none). Without `archive` a
 * release from 0.239.0 on answers `declared-in-archive`: its answer is in bytes not yet fetched.
 * An older release declares nothing and has no worker this controller can start.
 */
export function ownerProtocolOf(target: {
  version: string;
  archive?: { declaration: unknown };
}): ConsumerUpdateDeclaration | 'declared-in-archive' | null {
  if (target.archive && target.archive.declaration !== undefined) {
    const declared = ConsumerUpdateDeclarationSchema.safeParse(
      target.archive.declaration,
    );
    return declared.success ? declared.data : null;
  }
  return !target.archive &&
    compareSemanticVersions(target.version, FIRST_DECLARING_RELEASE) >= 0
    ? 'declared-in-archive'
    : null;
}

const ArchiveDeclarationSchema = z.looseObject({
  consumerUpdate: z.unknown().optional(),
});

/** The declaration of an extracted archive, read from the package manifest the signed suite fixed. */
export async function readArchiveOwnerDeclaration(
  packageRoot: string,
): Promise<{ declaration: unknown }> {
  const manifest = ArchiveDeclarationSchema.parse(
    JSON.parse(await readFile(path.join(packageRoot, 'package.json'), 'utf8')),
  );
  return { declaration: manifest.consumerUpdate };
}

/**
 * The contract of the target a launch admitted, from the runtime copy the launch fixed. Its
 * digest covers the manifest, so this is the declaration of the signed archive and not a claim
 * of the process that happens to run it.
 */
export async function launchOwnerContract(launch: {
  updaterRoot: string;
  suite: { version: string };
}): Promise<ConsumerUpdateDeclaration> {
  const contract = ownerProtocolOf({
    version: launch.suite.version,
    archive: await readArchiveOwnerDeclaration(launch.updaterRoot),
  });
  if (contract === null || contract === 'declared-in-archive')
    throw new Error(unsupportedOwnerProtocolRefusal(launch.suite.version));
  return contract;
}

/** The refusal for a target whose worker this controller cannot speak to. */
export function unsupportedOwnerProtocolRefusal(version: string): string {
  return `consumer-update-target-protocol-unsupported: release ${version} declares no owner protocol this launcher can speak, so it is not started.`;
}

/**
 * Why an updater does not read a consumer, and what brings it to a release that does. A receipt of
 * an earlier layout has no release to name: the last updater that migrated it is 0.227.6, and it
 * is not a way up from here.
 */
export function consumerTooOldRefusal(
  version: string | null,
  readsFrom: string = MINIMUM_CONSUMER_RELEASE,
): string {
  if (version === null)
    return 'consumer-update-source-too-old: .devkit/dependencies.json is a receipt of an earlier layout (before schema 6), which no updater from 0.227.7 on reads.';
  return `consumer-update-source-too-old: this updater reads consumers that run ${readsFrom} or later and found a consumer that runs ${version}. Update it to ${readsFrom} first with \`devkit consumer-update . --version ${readsFrom}\`, then update again.`;
}

/** Whether the target's reader accepts a consumer of this release; the refusal names the way up. */
export function assertTargetReadsConsumer(
  contract: ConsumerUpdateDeclaration,
  installedVersion: string | null,
): void {
  if (
    installedVersion !== null &&
    compareSemanticVersions(installedVersion, contract.readsConsumersFrom) < 0
  )
    throw new Error(consumerTooOldRefusal(installedVersion, contract.readsConsumersFrom));
}
