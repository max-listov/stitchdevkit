import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import { writeConsumerOriginProfile } from '../../../src/consumer-update/origin-profile-write.ts';
import { readReleaseOrigin } from '../../../src/release-origin-read.ts';
import { replicateReleaseOrigin } from '../../../src/release-origin-replica.ts';
import { ReleaseVersionSchema } from '../../../src/release-version.ts';
import { Sha256HexSchema } from '../../../src/wire-primitives.ts';

const BootstrapSchema = z.strictObject({
  stagingRoot: AbsolutePathSchema,
  originRoot: AbsolutePathSchema,
  approvedPublicKeyPath: AbsolutePathSchema,
  expectedVersion: ReleaseVersionSchema,
  expectedSuiteDigest: Sha256HexSchema,
  carrier: z.string().min(1).max(512),
  targetRoot: AbsolutePathSchema.optional(),
});
export type HostedOriginBootstrap = z.infer<typeof BootstrapSchema>;

/** Trust is operator-provisioned independently; downloaded candidate keys are never used. */
export async function bootstrapHostedConsumerOrigin(input: HostedOriginBootstrap) {
  const declaration = BootstrapSchema.parse(input);
  const publicKeyPem = await readFile(declaration.approvedPublicKeyPath, 'utf8');
  const verified = await readReleaseOrigin({
    originRoot: declaration.stagingRoot,
    publicKeyPem,
    version: declaration.expectedVersion,
    expectedSuiteDigest: declaration.expectedSuiteDigest,
  });
  if (verified.status !== 'ok')
    throw new Error(`hosted-origin-refused: ${verified.status}`);
  const replica = await replicateReleaseOrigin({
    sourceRoot: declaration.stagingRoot,
    targetRoot: declaration.originRoot,
    publicKeyPem,
    source: declaration.carrier,
  });
  if (replica.status !== 'replicated')
    throw new Error(`hosted-origin-replication-refused: ${replica.status}`);
  const installed = await readReleaseOrigin({
    originRoot: declaration.originRoot,
    publicKeyPem,
    version: declaration.expectedVersion,
    expectedSuiteDigest: declaration.expectedSuiteDigest,
  });
  if (
    installed.status !== 'ok' ||
    replica.receipt.version !== declaration.expectedVersion
  )
    throw new Error('hosted-origin-approved-version-mismatch');
  const profile = await writeConsumerOriginProfile({
    originRoot: declaration.originRoot,
    publicKeyPath: declaration.approvedPublicKeyPath,
    ...(declaration.targetRoot ? { targetRoot: declaration.targetRoot } : {}),
  });
  return { replica, profile };
}

if (import.meta.main) {
  const file = Bun.argv[2];
  if (!file || Bun.argv.length !== 3)
    throw new Error('Usage: hosted-origin <approved-bootstrap.json>');
  const result = await bootstrapHostedConsumerOrigin(
    BootstrapSchema.parse(await Bun.file(file).json()),
  );
  console.log(
    JSON.stringify({
      status: 'installed',
      revision: result.replica.receipt.revision,
      version: result.replica.receipt.version,
    }),
  );
}
