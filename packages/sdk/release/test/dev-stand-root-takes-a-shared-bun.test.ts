import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, symlink } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  resolveAccessibleDevStandExecutable,
  resolveDevStandExecutablePath,
} from '../src/dev-stand/executable.ts';
import { createFakeExecutable } from './fixtures/dev-stand-launcher-host.ts';

/*
 * A stand started as root runs `bun` from a place every account shares, not from root's home: a
 * `bun` under `/root` (named there, or a link into it) is the last candidate even for root, who can
 * traverse it, so the unit a root operator writes is the unit an unprivileged one would. The
 * candidates and the identity are arguments; nothing is written under `/root` — a candidate there is
 * a name or a link that is ranked and never opened.
 */

const tempRoot = temporaryRoots();
const ROOT = { uid: 0, gid: 0 };
/**
 * A `bun` in root's home that no machine has, so that what the ranking reads is the name: a real
 * one is often a link back out to a shared install, and the answer would depend on the machine.
 */
const IN_ROOT_HOME = '/root/.devkit-test-absent/bin/bun';

async function candidates() {
  const root = await tempRoot.shortRoot('dev-stand-root-bun-');
  await chmod(root, 0o755);
  const repo = path.join(root, 'repo');
  await mkdir(repo, { recursive: true });
  const linkIntoRootHome = path.join(root, 'linked', 'bun');
  await mkdir(path.dirname(linkIntoRootHome), { recursive: true });
  await symlink(IN_ROOT_HOME, linkIntoRootHome);
  return {
    repo,
    linkIntoRootHome,
    namedInRootHome: IN_ROOT_HOME,
    elsewhere: await createFakeExecutable(path.join(root, 'elsewhere'), 'bun'),
    preferred: await createFakeExecutable(path.join(root, 'preferred'), 'bun'),
  };
}

function resolveAsRoot(input: {
  repo: string;
  found: readonly string[];
  preferredBinDirs?: readonly string[];
}) {
  return resolveAccessibleDevStandExecutable({
    declared: 'bun',
    canonicalRepoRoot: input.repo,
    which: () => input.found[0] ?? null,
    whichAll: () => input.found,
    identity: ROOT,
    strict: true,
    ...(input.preferredBinDirs ? { preferredBinDirs: input.preferredBinDirs } : {}),
  });
}

/** The first candidate by rank alone, before any is opened: the order a unit is written from. */
function rankedFirst(input: { repo: string; found: readonly string[] }) {
  return resolveDevStandExecutablePath({
    declared: 'bun',
    canonicalRepoRoot: input.repo,
    which: () => input.found[0] ?? null,
    whichAll: () => input.found,
  });
}

describe('the bun a root stand runs', () => {
  test('ranks a bun in root home, named there or linked there, after any other', async () => {
    const found = await candidates();
    for (const inRootHome of [found.namedInRootHome, found.linkIntoRootHome])
      expect(
        rankedFirst({ repo: found.repo, found: [inRootHome, found.elsewhere] }),
      ).toBe(found.elsewhere);
  });

  test('is not the one in root home, whether it is named there or linked there, wherever it stands on PATH', async () => {
    const found = await candidates();
    expect(
      await resolveAsRoot({
        repo: found.repo,
        found: [found.namedInRootHome, found.linkIntoRootHome, found.elsewhere],
      }),
    ).toBe(found.elsewhere);
    expect(
      await resolveAsRoot({
        repo: found.repo,
        found: [found.linkIntoRootHome, found.namedInRootHome, found.elsewhere],
      }),
    ).toBe(found.elsewhere);
  });

  test("is the machine's preferred one before any other the PATH finds first", async () => {
    const found = await candidates();
    expect(
      await resolveAsRoot({
        repo: found.repo,
        found: [found.namedInRootHome, found.elsewhere],
        preferredBinDirs: [path.dirname(found.preferred)],
      }),
    ).toBe(found.preferred);
  });
});
