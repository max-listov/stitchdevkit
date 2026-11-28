import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { commandText, runFiniteCommand } from 'stitchdevkit';
import type { ReleaseOwnerProfile } from './contract.ts';

const ACCOUNT_LOOKUP_TIMEOUT_MS = 10_000;
const ACCOUNT_LOOKUP_MAX_OUTPUT_BYTES = 4_096;

async function accountUid(account: string): Promise<number> {
  const lookup = await runFiniteCommand({
    argv: ['id', '-u', account],
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: ACCOUNT_LOOKUP_MAX_OUTPUT_BYTES } },
    timeoutMs: ACCOUNT_LOOKUP_TIMEOUT_MS,
  });
  const { exitCode } = lookup;
  const uid = Number(commandText(lookup, 'stdout', { trim: true, invalid: 'replace' }));
  if (exitCode !== 0 || !Number.isSafeInteger(uid) || uid <= 0) {
    throw new Error('Release gate account is unavailable or privileged');
  }
  return uid;
}

export async function assertOperatorDirectory(input: {
  target: string;
  expectedUid: number | readonly number[];
  label: string;
}): Promise<void> {
  const [metadata, resolved] = await Promise.all([
    lstat(input.target),
    realpath(input.target),
  ]);
  if (
    !metadata.isDirectory() ||
    metadata.isSymbolicLink() ||
    !(Array.isArray(input.expectedUid)
      ? input.expectedUid.includes(metadata.uid)
      : metadata.uid === input.expectedUid) ||
    resolved !== input.target ||
    (metadata.mode & 0o022) !== 0
  ) {
    throw new Error(`${input.label} ownership or canonical-path contract failed`);
  }
}

async function assertOperatorKey(input: {
  target: string;
  privateKey: boolean;
}): Promise<void> {
  const [metadata, resolved] = await Promise.all([
    lstat(input.target),
    realpath(input.target),
  ]);
  const forbiddenMode = input.privateKey ? 0o077 : 0o022;
  if (
    !metadata.isFile() ||
    metadata.isSymbolicLink() ||
    metadata.uid !== 0 ||
    resolved !== input.target ||
    (metadata.mode & forbiddenMode) !== 0
  ) {
    throw new Error('Release key ownership or canonical-path contract failed');
  }
}

/**
 * Verify the installed, operator-controlled half of self-release policy.
 *
 * Callers never supply these values: every command reads one fixed root-owned
 * policy file. This check proves that its referenced mutable authorities are
 * canonical directories with the expected owner before any candidate work.
 */
export async function verifyReleaseOwnerInstallationPolicy(
  profile: ReleaseOwnerProfile,
): Promise<void> {
  const gateUid = await accountUid(profile.gateUser);
  await assertOperatorDirectory({
    target: profile.repositoryRoot,
    expectedUid: [0, gateUid],
    label: 'repository root',
  });
  await assertOperatorDirectory({
    target: profile.originRoot,
    expectedUid: 0,
    label: 'signed origin root',
  });
  await assertOperatorDirectory({
    target: profile.stateRoot,
    expectedUid: 0,
    label: 'transaction state root',
  });
  for (const keyPath of [profile.publicKeyPath, profile.privateKeyPath]) {
    const parent = path.dirname(keyPath);
    const [metadata, resolved] = await Promise.all([lstat(parent), realpath(parent)]);
    if (
      !metadata.isDirectory() ||
      metadata.isSymbolicLink() ||
      metadata.uid !== 0 ||
      (metadata.mode & 0o022) !== 0 ||
      resolved !== parent
    ) {
      throw new Error(
        'Release key directory ownership or canonical-path contract failed',
      );
    }
  }
  await assertOperatorKey({ target: profile.publicKeyPath, privateKey: false });
  await assertOperatorKey({ target: profile.privateKeyPath, privateKey: true });
}
