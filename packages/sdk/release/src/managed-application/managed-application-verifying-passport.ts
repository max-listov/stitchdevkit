import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { MANAGED_APPLICATION_RUNTIME_IDENTITY_RELATIVE_PATH } from '../contract/environment.ts';
import {
  type ManagedApplicationRuntimePassport,
  ManagedApplicationRuntimePassportSchema,
  passportMatchesItsSeal,
} from '../contract/managed-application-runtime.ts';
import { ActiveReleaseControlSchema, publisherIsGone } from '../engine/control.ts';

async function boundedJson(file: string): Promise<unknown> {
  if ((await stat(file)).size > 256 * 1024)
    throw new Error('verification-evidence-oversized');
  return JSON.parse(await readFile(file, 'utf8'));
}

/** Only a live verify attempt and its current immutable candidate may extend observation authority. */
export async function readVerifyingApplicationPassport(input: {
  runtimeRoot: string;
  published: ManagedApplicationRuntimePassport;
  observedSha: string;
}): Promise<ManagedApplicationRuntimePassport | null> {
  try {
    const root = await realpath(input.runtimeRoot);
    const control = ActiveReleaseControlSchema.parse(
      await boundedJson(path.join(root, 'state/runtime/control/active.json')),
    );
    if (control.stage !== 'verify' || control.sha !== input.observedSha) return null;
    if (await publisherIsGone(control)) return null;
    const candidate = path.join(root, 'releases', control.sha);
    if (
      (await realpath(candidate)) !== candidate ||
      (await realpath(path.join(root, 'current'))) !== candidate
    )
      return null;
    const passport = ManagedApplicationRuntimePassportSchema.parse(
      await boundedJson(
        path.join(candidate, MANAGED_APPLICATION_RUNTIME_IDENTITY_RELATIVE_PATH),
      ),
    );
    if (
      passport.releaseSha !== control.sha ||
      canonicalJson(passport.identity) !== canonicalJson(input.published.identity) ||
      passport.declaration.applicationId !== input.published.declaration.applicationId ||
      passport.declaration.runtime.targetId !==
        input.published.declaration.runtime.targetId ||
      !passportMatchesItsSeal(passport)
    )
      return null;
    return passport;
  } catch {
    // tolerates: a candidate passport that does not verify; there is then no verified candidate authority, and the caller retains the published passport's strict check.
    return null;
  }
}
