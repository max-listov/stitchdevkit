import path from 'node:path';

/** The lock beside an attestation: held for the whole gate run by the verifier that runs it. */
export function gateLockPath(attestationPath: string): string {
  return `${attestationPath}.lock`;
}

/** The record of the run the lock holder is making now: the nonce Quality answers to. */
export function gateRunPath(attestationPath: string): string {
  return `${gateLockPath(attestationPath)}.run`;
}

/** The witnesses Quality appended during that run, one JSON line each. */
export function gateWitnessPath(attestationPath: string): string {
  return `${gateLockPath(attestationPath)}.witness`;
}

/**
 * Every file the gate lock can leave beside an attestation: the lock, its retirement lock (taken
 * when a directory of an older suite is removed), the reclaim guard each of them uses while an
 * owner that is gone is replaced, and the run record with the witnesses of the run the holder
 * makes. None is source: a digest that read them would change between a run, which holds the
 * lock, and the inspection that follows it.
 */
export function gateLockFiles(attestationPath: string): string[] {
  const lock = gateLockPath(attestationPath);
  return [
    lock,
    `${lock}.reclaim`,
    `${lock}.retire`,
    `${lock}.retire.reclaim`,
    gateRunPath(attestationPath),
    gateWitnessPath(attestationPath),
  ];
}

/** The name StitchKit stages a lock record under, in the lock's directory, before it links it. */
const LOCK_STAGING_NAME = /^\.lock-[0-9a-f-]{36}\.tmp$/;

/**
 * Whether a file is a lock record a verifier is staging right now. It exists for the moment
 * between writing a record and linking it, so a digest that listed it may find it gone or read
 * bytes that the next inspection will not see; it is never source.
 */
export function isLockStaging(file: string): boolean {
  return LOCK_STAGING_NAME.test(path.basename(file));
}
