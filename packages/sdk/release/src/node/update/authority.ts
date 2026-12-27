import { readConsumerOriginProfile } from '../../../../src/consumer-update/origin-profile.ts';
import { readReleaseOrigin } from '../../../../src/release-origin-read.ts';
import type { NodeUpdateAuthority } from './contract.ts';
import { NodeUpdateRefusal } from './refusal.ts';

/** A newer signed head may arrive, but it cannot change the candidate's accepted identity. */
export async function proveNodeUpdateAuthority(input: {
  authority: NodeUpdateAuthority;
  platform: NodeJS.Platform;
  targetRoot: string;
  homeDirectory?: string;
}): Promise<void> {
  const profile = await readConsumerOriginProfile(input);
  if (profile.status !== 'installed') throw new NodeUpdateRefusal('authority-unbound');
  const exact = await readReleaseOrigin({
    originRoot: profile.profile.originRoot,
    publicKeyPem: profile.publicKeyPem,
    version: input.authority.version,
  });
  if (
    exact.status !== 'ok' ||
    exact.manifest.releaseDigest !== input.authority.releaseDigest
  )
    throw new NodeUpdateRefusal('authority-candidate-mismatch');
  const head = await readReleaseOrigin({
    originRoot: profile.profile.originRoot,
    publicKeyPem: profile.publicKeyPem,
  });
  if (
    head.status !== 'ok' ||
    head.channel === null ||
    head.channel.revision < input.authority.revision
  )
    throw new NodeUpdateRefusal('authority-revision-behind');
}
