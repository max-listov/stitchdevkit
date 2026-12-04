import path from 'node:path';
import { gitQuery } from './git-query.ts';
import type { Passport } from './passport-schema.ts';

export type RepositoryIdentityVerification =
  | {
      status: 'matched' | 'mismatched';
      declaredRepositoryId: string;
      originRepositoryId: string;
      declaredSource:
        | '.passport.json identity.repositoryId'
        | '.passport.json identity.originRepositoryId';
      originSource: '.git remote.origin.url';
    }
  | {
      status: 'unverified';
      reason: 'not-a-git-checkout' | 'origin-missing' | 'origin-ambiguous';
    };

export function repositoryIdFromRemote(remote: string): string | null {
  const trimmed = remote.trim();
  if (trimmed.length === 0) return null;
  let pathname: string;
  const scp = trimmed.match(/^[^@/]+@[^:]+:(.+)$/);
  if (scp?.[1]) {
    pathname = scp[1];
  } else {
    try {
      const url = new URL(trimmed);
      if (!['http:', 'https:', 'ssh:', 'git:'].includes(url.protocol)) return null;
      pathname = url.pathname;
    } catch {
      // tolerates: a remote that is not a URL; it names no repository path (null).
      return null;
    }
  }
  const normalized = pathname.replace(/^\/+/, '').replace(/\.git$/, '');
  return normalized.length === 0 ? null : normalized;
}

function verifyAgainstOrigin(
  declaration: Passport,
  origins: readonly string[] | null,
): RepositoryIdentityVerification {
  if (origins === null) {
    return { status: 'unverified', reason: 'not-a-git-checkout' };
  }
  if (origins.length === 0) {
    return { status: 'unverified', reason: 'origin-missing' };
  }
  if (origins.length !== 1) {
    return { status: 'unverified', reason: 'origin-ambiguous' };
  }
  const originRepositoryId = repositoryIdFromRemote(origins[0] ?? '');
  if (originRepositoryId === null) {
    return { status: 'unverified', reason: 'origin-ambiguous' };
  }
  const declaredRepositoryId =
    declaration.identity.originRepositoryId ?? declaration.identity.repositoryId;
  return {
    status: declaredRepositoryId === originRepositoryId ? 'matched' : 'mismatched',
    declaredRepositoryId,
    originRepositoryId,
    declaredSource:
      declaration.identity.originRepositoryId === undefined
        ? '.passport.json identity.repositoryId'
        : '.passport.json identity.originRepositoryId',
    originSource: '.git remote.origin.url',
  };
}

/** A git-dir path or a handful of remote URLs; 64 KiB is far past any real answer. */
const GIT_QUERY_MAX_OUTPUT_BYTES = 64 * 1024;

export async function originUrls(root: string): Promise<readonly string[] | null> {
  if (
    (await gitQuery(root, ['rev-parse', '--git-dir'], GIT_QUERY_MAX_OUTPUT_BYTES)) ===
    null
  )
    return null;
  const configured = await gitQuery(
    root,
    ['config', '--get-all', 'remote.origin.url'],
    GIT_QUERY_MAX_OUTPUT_BYTES,
  );
  return new TextDecoder()
    .decode(configured ?? new Uint8Array())
    .split('\n')
    .filter((value) => value.length > 0);
}

/** Compare a declaration's copied identity with the checkout that can verify it. */
export async function verifyRepositoryIdentity(
  root: string,
  declaration: Passport,
): Promise<RepositoryIdentityVerification> {
  return verifyAgainstOrigin(declaration, await originUrls(path.resolve(root)));
}

export function assertRepositoryIdentity(
  verification: RepositoryIdentityVerification,
): void {
  if (verification.status !== 'mismatched') return;
  throw new Error(
    `${verification.declaredSource} is ${verification.declaredRepositoryId}, while ${verification.originSource} is ${verification.originRepositoryId}; the two identity sources disagree`,
  );
}
