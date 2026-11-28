import { randomUUID } from 'node:crypto';
import { readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { HostAppsCatalogSchema } from '../host-apps/contract.ts';
import { hostAppsPlatformPaths } from '../host-apps/paths.ts';
import { readResidentNodeFrame } from '../node/resident/node-read-transport.ts';
import { CatalogReaderCapabilitySchema } from './catalog-reader-contract.ts';

const CatalogReaderBindingSchema = z.strictObject({
  socketPath: AbsolutePathSchema,
});

/** Called under the catalog lock, which also fences installer activation. */
export async function assertCatalogReaderCompatible(
  catalogFile: string,
  candidateBytes: string,
): Promise<void> {
  const bytes = await readFile(`${catalogFile}.reader.json`, 'utf8').catch(
    (error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    },
  );
  const paths = hostAppsPlatformPaths({ targetRoot: '/' });
  const socketPath =
    bytes === null
      ? path.resolve(catalogFile) === path.join(paths.stateRoot, 'catalog.json')
        ? paths.residentReadSocket
        : null
      : CatalogReaderBindingSchema.parse(JSON.parse(bytes)).socketPath;
  // Uninstalled host-shaped roots have no live consumer. Installation binds them before activation.
  if (socketPath === null) return;
  const candidateSha256 = sha256Hex(candidateBytes);
  const candidateFile = `${catalogFile}.pending`;
  await writeFileAtomic(candidateFile, candidateBytes, { mode: 0o640 });
  try {
    await proveCatalogReader(socketPath, undefined, candidateSha256);
  } finally {
    await rm(candidateFile, { force: true });
  }
}

/** The resident reads only its own pending catalog, never a caller-supplied path. */
export async function validatePendingCatalog(
  catalogFile: string,
  expectedSha256: string,
): Promise<string> {
  const candidateFile = `${catalogFile}.pending`;
  if ((await stat(candidateFile)).size > 16 * 1_048_576)
    throw new Error('catalog-candidate-oversized');
  const bytes = await readFile(candidateFile);
  const sha256 = sha256Hex(bytes);
  if (sha256 !== expectedSha256) throw new Error('catalog-candidate-changed');
  HostAppsCatalogSchema.parse(JSON.parse(bytes.toString('utf8')));
  return sha256;
}

export async function proveCatalogReader(
  socketPath: string,
  expectedPid?: number,
  candidateSha256?: string,
  signal?: AbortSignal,
): Promise<z.infer<typeof CatalogReaderCapabilitySchema>> {
  signal?.throwIfAborted();
  const requestId = randomUUID();
  let raw: unknown;
  try {
    raw = await readResidentNodeFrame(
      {
        schema: 'resident-node-read-request/v1',
        requestId,
        operation: 'catalog-reader-capability',
        ...(candidateSha256 ? { candidateSha256 } : {}),
      },
      {
        socketPath,
        timeoutMs: 2_000,
        maxResponseBytes: 4096,
        ...(signal ? { signal } : {}),
      },
    );
  } catch (cause) {
    if (signal?.aborted) throw cause;
    throw new Error(
      'catalog-reader-unavailable: install and verify the node reader before catalog mutation',
    );
  }
  const response = z
    .strictObject({
      schema: z.literal('resident-node-read-response/v1'),
      requestId: z.literal(requestId),
      status: z.literal('ok'),
      operation: z.literal('catalog-reader-capability'),
      result: CatalogReaderCapabilitySchema,
    })
    .safeParse(raw);
  if (
    !response.success ||
    response.data.result.candidateSha256 !== (candidateSha256 ?? null) ||
    (expectedPid !== undefined && response.data.result.pid !== expectedPid)
  ) {
    throw new Error(
      'catalog-reader-incompatible: install and verify the matching node reader before catalog mutation',
    );
  }
  return response.data.result;
}
