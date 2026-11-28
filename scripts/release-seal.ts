#!/usr/bin/env bun
import { randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { orNullWhenAbsent } from 'stitchdevkit';
import { defaultPublicationRoot } from 'stitchdevkit/release';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import {
  abandonReleaseTransaction,
  publishedByAttempt,
} from './release-transaction/abandon.ts';
import { ReleaseOwnerProfileSchema } from './release-transaction/contract.ts';
import { readRootOwnedFile } from './release-transaction/io.ts';
import { syncInternalReleaseJob } from './release-transaction/operator-install.ts';
import { OWNER_PROFILE_FILE } from './release-transaction/owner-profile.ts';
import { sealOwnerProfile } from './release-transaction/seal.ts';

const PackageSchema = z.object({ version: z.string() });

/**
 * Seal the owner profile at `profile` for one candidate.
 *
 * The version is compared with the canonical checkout the profile names, the
 * previous profile is kept beside it as `.bak` (one file, replaced by every seal:
 * nothing reads it, and a copy per release would grow the directory without bound),
 * and the new one replaces it atomically with the same mode. `ownerUid` is the owner the
 * file and the transaction state must have; it is root on a real node.
 *
 * A corrected candidate for the same version sets the earlier attempt aside
 * first, through the transaction's own `abandon`, which refuses an attempt that
 * published anything — so a published version is never sealed for another
 * commit, and the refusal names what it produced.
 */
export async function sealInstalledOwnerProfile(input: {
  profile: string;
  candidateSha: string;
  version: string;
  ownerUid: number;
  now: Date;
  /** Where the checkout's version is read; the profile's `repositoryRoot` on a node. */
  packageVersionOf?: (repositoryRoot: string) => Promise<string>;
  /** Where attempts live; the profile's `stateRoot` on a node. */
  stateRoot?: string;
  /** Where a set-aside attempt's publication run is closed; the node's journal by default. */
  publicationRoot?: string;
}) {
  const installed = await readRootOwnedFile(input.profile, 65_536, input.ownerUid);
  const profile = ReleaseOwnerProfileSchema.parse(JSON.parse(installed));
  const packageVersion = await (
    input.packageVersionOf ??
    (async (root: string) =>
      PackageSchema.parse(
        JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')),
      ).version)
  )(profile.repositoryRoot);
  const decision = sealOwnerProfile(installed, {
    candidateSha: input.candidateSha,
    version: input.version,
    packageVersion,
    sealedAt: input.now.toISOString(),
  });
  if (decision.status === 'already-sealed') return decision;
  const stateRoot = input.stateRoot ?? profile.stateRoot;
  const publicationRoot = input.publicationRoot ?? defaultPublicationRoot();
  const attemptOf = (version: string) =>
    orNullWhenAbsent(() => stat(path.join(stateRoot, version, 'state.json')));
  const abandoned =
    decision.status === 'resealed' && (await attemptOf(input.version)) !== null
      ? await abandonReleaseTransaction({
          stateRoot,
          version: input.version,
          suffix: randomUUID().slice(0, 8),
          expectedUid: input.ownerUid,
          publication: {
            root: publicationRoot,
            reason: `candidate ${decision.previousCandidateSha?.slice(0, 8) ?? 'unknown'} of ${input.version} resealed as ${input.candidateSha.slice(0, 8)}`,
          },
        })
      : null;
  /*
   * A new version sealed over an attempt of another one that never published leaves that
   * attempt where nothing will move it again; it is set aside with its run closed. One that
   * did publish is a released version and stays as it is.
   */
  const previous = decision.previousVersion;
  if (
    previous &&
    previous !== input.version &&
    (await attemptOf(previous)) !== null &&
    (await publishedByAttempt({
      stateRoot,
      version: previous,
      expectedUid: input.ownerUid,
    })) === null
  )
    await abandonReleaseTransaction({
      stateRoot,
      version: previous,
      suffix: randomUUID().slice(0, 8),
      expectedUid: input.ownerUid,
      publication: {
        root: publicationRoot,
        reason: `${previous} was left for ${input.version} before it published`,
      },
    });
  const mode = (await stat(input.profile)).mode & 0o777;
  await writeFileAtomic(`${input.profile}.bak`, installed, { mode });
  await writeFileAtomic(input.profile, decision.text, { mode });
  return {
    status: decision.status,
    version: input.version,
    candidateSha: input.candidateSha,
    previousVersion: decision.previousVersion,
    previousCandidateSha: decision.previousCandidateSha,
    abandoned: abandoned?.archivedAt ?? null,
  };
}

/**
 * `sudo bun scripts/release-seal.ts <candidate-sha> <version>`.
 *
 * Root only, and argument-checked rather than argument-free: the transaction
 * behind `release:publish` still takes nothing from its caller, and this is the
 * one operator step before it — what the operator used to do by editing the file.
 */
if (import.meta.main) {
  const [candidateSha, version] = Bun.argv.slice(2);
  if (!candidateSha || !version || Bun.argv.length !== 4) {
    console.error('Usage: sudo bun scripts/release-seal.ts <candidate-sha> <version>');
    process.exit(2);
  }
  if (process.getuid?.() !== 0) throw new Error('release-seal-requires-root');
  console.log(
    JSON.stringify(
      await sealInstalledOwnerProfile({
        profile: OWNER_PROFILE_FILE,
        candidateSha,
        version,
        ownerUid: 0,
        now: new Date(),
      }),
    ),
  );
  await syncInternalReleaseJob();
}
