import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { createManagedFileBoundary, ManagedFileError } from 'stitchkit/files';
import { z } from 'zod';
import { isMissing } from '../../../../src/fs-presence.ts';
import { PassportRepositoryIdentitySchema } from '../../../../src/passport-repository-identity.ts';
import {
  type RuntimeAttribution,
  RuntimeAttributionSchema,
  type RuntimeRepository,
} from '../../contract/runtime-attribution.ts';
import { RELEASE_PASSPORT_FILE } from '../../release/passport-read.ts';
import type { ObservedTargetSighting } from './observed-targets.ts';

const RuntimePassportReadSchema = z.object({
  schemaVersion: z.literal(1),
  identity: PassportRepositoryIdentitySchema,
});

type Evidence = Omit<RuntimeRepository, 'matchesDeclaration'>;

/** One read's cache only: never keep a checkout's ownership across observations. */
export function createRuntimeRepositoryReader(signal: AbortSignal) {
  const directories = new Map<string, Promise<Evidence | null>>();
  const nearest = (directory: string): Promise<Evidence | null> => {
    const cached = directories.get(directory);
    if (cached) return cached;
    const reading = (async () => {
      signal.throwIfAborted();
      const boundary = await createManagedFileBoundary({
        root: directory,
        maxReadBytes: 1_048_576,
      });
      try {
        const file = await boundary.read(RELEASE_PASSPORT_FILE, {
          rejectSymlinks: true,
          stable: true,
          signal,
        });
        let raw: unknown;
        try {
          raw = JSON.parse(new TextDecoder().decode(file.bytes));
        } catch {
          throw new Error('runtime repository passport is invalid JSON');
        }
        const parsed = RuntimePassportReadSchema.safeParse(raw);
        if (!parsed.success) throw new Error('runtime repository passport is invalid');
        const { repositoryId, project, productName, supersededBy } = parsed.data.identity;
        return {
          root: directory,
          identity: {
            repositoryId,
            ...(project ? { project } : {}),
            ...(productName ? { productName } : {}),
            ...(supersededBy ? { supersededBy } : {}),
          },
        };
      } catch (error) {
        if (!(error instanceof ManagedFileError) || error.code !== 'FILE_NOT_FOUND')
          throw error;
      }
      // A nested repository without a passport does not inherit somebody else's.
      try {
        await lstat(path.join(directory, '.git'));
        return null;
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
      const parent = path.dirname(directory);
      if (parent === directory) return null;
      return nearest(parent);
    })();
    directories.set(directory, reading);
    return reading;
  };
  return async (sighting: ObservedTargetSighting): Promise<Evidence | null> => {
    signal.throwIfAborted();
    const cwd = sighting.workingDirectory ?? sighting.compose?.workingDirectory;
    const candidate = cwd ?? sighting.program;
    if (!candidate || !path.isAbsolute(candidate)) return null;
    const resolved = await realpath(candidate).catch((error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    });
    signal.throwIfAborted();
    if (resolved === null) return null;
    const directory = cwd ? resolved : path.dirname(resolved);
    if (directory.split(path.sep).length > 64)
      throw new Error('runtime repository search exceeds 64 ancestors');
    return nearest(directory);
  };
}

/** Declarations win; checkout evidence cannot grant control or invent deployment coordinates. */
export function withRuntimeRepository(
  attribution: RuntimeAttribution,
  repository: Evidence | null,
): RuntimeAttribution {
  if (
    !repository ||
    attribution.status === 'platform' ||
    attribution.status === 'third-party'
  )
    return attribution;
  return RuntimeAttributionSchema.parse({
    ...attribution,
    status: attribution.status === 'unknown' ? 'repository' : attribution.status,
    repository: {
      ...repository,
      matchesDeclaration: attribution.product
        ? attribution.product.repositoryId === repository.identity.repositoryId
        : null,
    },
    provenance: [
      ...attribution.provenance,
      {
        source: 'repository-passport',
        identity: path.join(repository.root, RELEASE_PASSPORT_FILE),
        revision: null,
      },
    ],
  });
}

/** A passport read failure must not erase an otherwise observed target or its declaration. */
export async function attributeRuntimeRepository(
  attribution: RuntimeAttribution,
  read: ReturnType<typeof createRuntimeRepositoryReader>,
  sighting: ObservedTargetSighting,
  signal: AbortSignal,
): Promise<RuntimeAttribution> {
  signal.throwIfAborted();
  if (attribution.status === 'platform' || attribution.status === 'third-party')
    return attribution;
  try {
    return withRuntimeRepository(attribution, await read(sighting));
  } catch (error) {
    signal.throwIfAborted();
    return RuntimeAttributionSchema.parse({
      ...attribution,
      repositoryFinding:
        error instanceof ManagedFileError
          ? error.code
          : 'repository-passport-unavailable',
    });
  }
}
