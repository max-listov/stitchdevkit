import path from 'node:path';
import { readBoundedRegularFile } from '../bounded-file.ts';
import { extractFrozenPackageArchive } from '../frozen-package-archive.ts';
import { DEVKIT_PACKAGE_NAME } from '../package-identity.ts';
import { packedBinMember } from '../packed-bin-contract.ts';
import { WorkspacePackageSchema } from '../packed-package.ts';
import type { RunScratch } from '../run-scratch.ts';
import type { SuiteVerificationResult } from '../suite.ts';

export const UPDATER_DELEGATION_ENV = 'DEVKIT_UPDATER_DELEGATED';

/**
 * Whether the installed updater must hand execution to the target's updater.
 *
 * A fix inside the updater is unreachable by construction for the consumer who
 * needs it: apply runs the *installed* updater, and the fix lives in the
 * archive it has not installed yet. One consumer hit exactly this — the staging
 * fix shipped in the target suite, and the installed updater kept failing on
 * the state its own dry run had left. Delegation closes the class: the
 * installed updater fetches and verifies, the target's updater applies.
 *
 * The marker caps the chain at one hop. After a hand-off the child's own
 * version equals the target's, so the version test also terminates; the marker
 * is the belt for the case where it somehow would not.
 */
export function updaterDelegation(input: {
  ownVersion: string;
  targetVersion: string;
  delegatedMarker: string | undefined;
}): boolean {
  if (input.delegatedMarker !== undefined) return false;
  return input.ownVersion !== input.targetVersion;
}

/**
 * Extract the target suite's DevKit package next to nothing else and return the
 * path of its updater CLI.
 *
 * Extraction happens outside the staging directory on purpose: the suite
 * verifier requires exactly the declared files of one suite, and unpacking into
 * staging would make the just-verified suite unverifiable. The archive's bytes
 * are copied into private scratch and checked there before anything is unpacked.
 * Both checksum and extraction read the same private copy.
 */
export async function extractTargetUpdater(input: {
  staging: string;
  suite: SuiteVerificationResult;
  /** Owning callers may confine extraction to their writable state directory. */
  scratchBase?: string;
}): Promise<{ updaterPath: string; scratch: RunScratch }> {
  const entry = input.suite.packages.find(
    (candidate) => candidate.name === DEVKIT_PACKAGE_NAME,
  );
  if (!entry) throw new Error(`Target suite carries no ${DEVKIT_PACKAGE_NAME} package`);
  const archivePath = path.join(input.staging, entry.archive);
  /*
   * The version is inside the directory, not in the prefix: a prefix that
   * carries the version is a prefix no other version sweeps, so every failed
   * bootstrap would leave an extracted package that only a consumer updating to
   * that exact version again would ever take away.
   */
  const frozen = await extractFrozenPackageArchive({
    archivePath,
    expectedSha256: entry.sha256,
    prefix: 'updater',
    ...(input.scratchBase ? { scratchBase: input.scratchBase } : {}),
  });
  try {
    const metadata = WorkspacePackageSchema.parse(
      JSON.parse(
        await readBoundedRegularFile(
          path.join(frozen.root, 'package.json'),
          4 * 1024 * 1024,
        ),
      ),
    );
    if (
      metadata.name !== DEVKIT_PACKAGE_NAME ||
      metadata.version !== input.suite.version ||
      !metadata.entrypoints?.update
    )
      throw new Error('Target updater package identity or declared entrypoint refused');
    const updaterPath = path.join(
      frozen.scratch.root,
      packedBinMember(metadata.entrypoints.update),
    );
    if (!(await Bun.file(updaterPath).exists()))
      throw new Error(
        `Target suite ${input.suite.version} ships no declared updater CLI; it cannot self-bootstrap`,
      );
    return { updaterPath, scratch: frozen.scratch };
  } catch (error) {
    await frozen.scratch.release();
    throw error;
  }
}
