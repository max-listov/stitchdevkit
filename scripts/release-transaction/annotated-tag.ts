import type { TransactionContext } from './context.ts';
import type { ReleaseOwnerProfile } from './contract.ts';
import { HOST_COMMAND_TIMEOUT_MS } from './host-command.ts';

const NO_REF = '0000000000000000000000000000000000000000';

/**
 * The bytes `git mktag` turns into the release's annotated tag. Every field comes
 * from the sealed profile, including the tagger time, so the same profile always
 * yields the same tag object and a resumed transaction can recompute it and compare.
 */
export function exactTagPayload(
  profile: Pick<
    ReleaseOwnerProfile,
    'candidateSha' | 'version' | 'sealedAt' | 'taggerName' | 'taggerEmail'
  >,
): string {
  const timestamp = Math.floor(Date.parse(profile.sealedAt) / 1000);
  return [
    `object ${profile.candidateSha}`,
    'type commit',
    `tag v${profile.version}`,
    `tagger ${profile.taggerName} <${profile.taggerEmail}> ${timestamp} +0000`,
    '',
    `StitchDevKit ${profile.version}`,
    '',
  ].join('\n');
}

/**
 * Create the release tag in the repository, or recognise that exactly this one is
 * already there. The ref is created by compare-and-swap from "absent", so a tag
 * that names different bytes is refused rather than moved, and the peeled commit
 * must be the sealed candidate.
 */
export async function createExactAnnotatedTag(tx: TransactionContext): Promise<string> {
  const { profile, shell } = tx;
  const tag = `v${profile.version}`;
  const tagObject = await tx.environment.host({
    argv: ['git', 'mktag'],
    cwd: profile.repositoryRoot,
    timeoutMs: HOST_COMMAND_TIMEOUT_MS,
    stdin: exactTagPayload(profile),
  });
  // tolerates: an unanswered lookup reads as "no tag"; `update-ref` with NO_REF below refuses when the tag exists, so a different tag is never replaced.
  const current = await shell
    .root(['git', 'rev-parse', '--verify', `refs/tags/${tag}`], profile.repositoryRoot)
    .catch(() => null);
  if (current && current !== tagObject)
    throw new Error(`Tag ${tag} already names different immutable bytes`);
  if (!current) {
    await shell.root(
      ['git', 'update-ref', `refs/tags/${tag}`, tagObject, NO_REF],
      profile.repositoryRoot,
    );
  }
  const peeled = await shell.root(
    ['git', 'rev-parse', `${tag}^{}`],
    profile.repositoryRoot,
  );
  if (peeled !== profile.candidateSha)
    throw new Error(`Tag ${tag} does not peel to sealed candidate`);
  return tagObject;
}
