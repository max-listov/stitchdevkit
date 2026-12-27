import { lstat } from 'node:fs/promises';
import path from 'node:path';
import {
  createManagedFileBoundary,
  ManagedFileError,
  writeFileAtomic,
} from 'stitchkit/files';
import { z } from 'zod';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import {
  ConsumerUpdateAdmissionRequestSchema,
  ConsumerUpdateAdmissionResponseSchema,
} from '../../../src/consumer-update/owner-contract.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';

const IssuedConsumerUpdateSchema = z.strictObject({
  schema: z.literal('consumer-update-issued/v1'),
  caller: z.string().min(1),
  request: ConsumerUpdateAdmissionRequestSchema,
  response: ConsumerUpdateAdmissionResponseSchema,
});
type IssuedConsumerUpdate = z.infer<typeof IssuedConsumerUpdateSchema>;

export function consumerUpdateIssuanceName(caller: string, request: unknown): string {
  return `${canonicalDigest({ caller, request: ConsumerUpdateAdmissionRequestSchema.parse(request) })}.json`;
}

export async function prepareConsumerUpdateIssuerState(root: string): Promise<void> {
  await mkdirExactMode(root, { recursive: true, mode: 0o700 });
  const metadata = await lstat(root);
  if (
    !metadata.isDirectory() ||
    metadata.isSymbolicLink() ||
    metadata.uid !== process.geteuid?.() ||
    (metadata.mode & 0o077) !== 0
  )
    throw new Error('Consumer update issuer state directory is unsafe');
}

async function issuanceBoundary(root: string) {
  await prepareConsumerUpdateIssuerState(root);
  return createManagedFileBoundary({ root, maxReadBytes: 262_144 });
}

export async function readConsumerUpdateIssuance(
  root: string,
  name: string,
): Promise<IssuedConsumerUpdate | null> {
  const boundary = await issuanceBoundary(root);
  try {
    const bytes = await boundary.read(name, {
      rejectSymlinks: true,
      singleLink: true,
      stable: true,
    });
    return IssuedConsumerUpdateSchema.parse(
      JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.bytes)),
    );
  } catch (error) {
    if (error instanceof ManagedFileError && error.code === 'FILE_NOT_FOUND') return null;
    throw error;
  }
}

export async function writeConsumerUpdateIssuance(
  root: string,
  name: string,
  value: IssuedConsumerUpdate,
): Promise<void> {
  await issuanceBoundary(root);
  await writeFileAtomic(
    path.join(root, name),
    `${JSON.stringify(IssuedConsumerUpdateSchema.parse(value))}\n`,
    {
      replace: false,
      mode: 0o600,
      durability: 'directory',
    },
  );
}
