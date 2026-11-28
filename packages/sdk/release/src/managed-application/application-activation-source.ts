import { constants } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { isMissing } from '../../../src/fs-presence.ts';
import { canonicalDigest } from '../../../src/index.ts';
import {
  passportDigest,
  passportMatchesItsSeal,
} from '../contract/managed-application-runtime.ts';
import { ProductionRuntimeManifestSchema } from '../contract/runtime-manifest.ts';
import { RUNTIME_MANIFEST_RELATIVE_PATH } from '../engine/owned-release-paths.ts';
import type { ReleaseActivationAttempt } from './application-activation-attempt.ts';
import {
  type ApplicationActivationContext,
  ApplicationActivationContextSchema,
} from './application-activation-context.ts';

/** Resolve capture identity from the exact selected release, never a mutable current link. */
export async function applicationActivationSource(input: {
  activation: ReleaseActivationAttempt;
  releaseRoot: string;
  releaseSha: string;
  processName: string;
  kind: ApplicationActivationContext['kind'];
  expectedEpoch: ApplicationActivationContext['expectedEpoch'];
}): Promise<ApplicationActivationContext | null> {
  const file = path.join(input.releaseRoot, RUNTIME_MANIFEST_RELATIVE_PATH);
  let handle: FileHandle;
  try {
    handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  try {
    const maximum = 1024 * 1024;
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maximum)
      throw new Error('application-activation-manifest-unavailable');
    const buffer = Buffer.alloc(maximum + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > maximum) throw new Error('application-activation-manifest-oversized');
    const raw: unknown = JSON.parse(buffer.subarray(0, size).toString('utf8'));
    const manifest = ProductionRuntimeManifestSchema.parse(raw);
    if (manifest.releaseSha !== input.releaseSha)
      throw new Error('application-activation-manifest-sha-mismatch');
    const passport = manifest.managedApplicationRuntime;
    if (!passport) return null;
    if (
      passport.releaseSha !== manifest.releaseSha ||
      !passportMatchesItsSeal(passport) ||
      canonicalDigest(passport.identity) !== canonicalDigest(manifest.identity)
    )
      throw new Error('application-activation-passport-mismatch');
    const roles =
      passport.declaration.roles.length > 0
        ? passport.declaration.roles
        : [
            {
              id: passport.declaration.componentId,
              processName: passport.declaration.processName,
            },
          ];
    const matches = roles.filter((role) => role.processName === input.processName);
    if (matches.length !== 1 || !matches[0]) return null;
    return ApplicationActivationContextSchema.parse({
      schema: 'application-activation-context/v1',
      activation: input.activation,
      kind: input.kind,
      applicationId: passport.declaration.applicationId,
      processName: input.processName,
      role: matches[0].id,
      releaseSha: input.releaseSha,
      declarationSha256: passport.declarationSha256,
      passportSha256: passportDigest(passport),
      runtimeManifestSha256: canonicalDigest(raw),
      expectedEpoch: input.expectedEpoch,
    });
  } finally {
    await handle.close();
  }
}
