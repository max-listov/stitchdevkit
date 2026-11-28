import { describe, expect, test } from 'bun:test';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { reclaimFinishedRelease } from '../scripts/release-reclaim.ts';
import { refuseStaleCandidate } from '../scripts/release-transaction/candidate-identity.ts';
import { reclaimFinishedScratch } from '../scripts/release-transaction/scratch-reclaim.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

/**
 * A finished transaction keeps its evidence and gives back its scratch.
 *
 * The workspace is a full local clone at the candidate — a quarter of a
 * gigabyte, and pure scratch the moment a verdict exists. Twenty-two of them
 * accumulated to 5.2GB on a machine with eight free, and the cost was not the
 * space but where it landed: two releases in one day were refused at
 * `gates-running` with `ENOSPC`, surfaced as failing tests that had nothing to
 * do with the change being released.
 *
 * Naming the clone, and later the gate cache, made the state root stop growing
 * visibly and hid the third shape: every release also leaves three read-backs
 * of the same seven files — from the origin, from what was staged, from what
 * GitHub served. Measured on this project's own root, 176 verified transactions
 * held 1.06 GB in those copies against 83 MB of clone and cache. Twice now the
 * part that was named shrank and the part that was not became the growth, which
 * is why these cases are about naming rather than about deleting.
 */
describe('a finished transaction gives back its scratch', () => {
  async function transactionRoot(): Promise<string> {
    const root = await tempRoot('devkit-reclaim-');
    return root;
  }

  async function attempt(
    root: string,
    name: string,
    state: string | null,
  ): Promise<string> {
    const workspace = path.join(root, name, 'workspace');
    await mkdir(workspace, { recursive: true });
    await writeFile(path.join(workspace, 'clone'), 'bytes');
    if (state !== null) {
      await writeFile(
        path.join(root, name, 'state.json'),
        JSON.stringify({ state, version: name }),
      );
    }
    return workspace;
  }

  /** The HOME the unprivileged gate run executes under: Bun's install cache. */
  async function gateHome(root: string, name: string): Promise<string> {
    const home = path.join(root, name, 'gate-home');
    await mkdir(path.join(home, '.bun'), { recursive: true });
    await writeFile(path.join(home, '.bun', 'cache'), 'bytes');
    return home;
  }

  /** The three read-backs a release takes to prove each publication step. */
  async function verificationCopies(root: string, name: string): Promise<string[]> {
    const copies: string[] = [];
    for (const scratch of ['origin-verification', 'mirror-staging', 'mirror-downloads']) {
      const target = path.join(root, name, scratch);
      await mkdir(target, { recursive: true });
      await writeFile(path.join(target, 'suite.tgz'), 'bytes');
      copies.push(target);
    }
    return copies;
  }

  /** What was packed, which `release:mirror` uploads after the receipt exists. */
  async function packedAssets(root: string, name: string): Promise<string> {
    const assets = path.join(root, name, 'assets', 'suite');
    await mkdir(assets, { recursive: true });
    await writeFile(path.join(assets, 'suite.tgz'), 'bytes');
    return path.join(root, name, 'assets');
  }

  /** The mirror step's own receipt: the only sign in the directory it ran. */
  async function mirrorReceipt(root: string, name: string): Promise<void> {
    await writeFile(path.join(root, name, 'mirror.json'), JSON.stringify({ ok: true }));
  }

  function profileFor(
    root: string,
    version: string,
    mirror?: { enabled: boolean },
  ): { stateRoot: string; version: string; mirror?: { enabled: boolean } } {
    return mirror ? { stateRoot: root, version, mirror } : { stateRoot: root, version };
  }

  test('a verified transaction loses its workspace and keeps everything else', async () => {
    const root = await transactionRoot();
    const workspace = await attempt(root, '0.1.0', 'release-verified');

    const reclaimed = await reclaimFinishedScratch(profileFor(root, '0.2.0'));

    expect(reclaimed).toEqual([workspace]);
    expect(await stat(workspace).catch(() => null)).toBeNull();
    expect(
      await stat(path.join(root, '0.1.0', 'state.json')).catch(() => null),
    ).not.toBeNull();
  });

  /* A transaction that stopped short still owns its workspace: it may resume. */
  test('an unfinished transaction is left alone', async () => {
    const root = await transactionRoot();
    const workspace = await attempt(root, '0.1.0', 'gates-running');

    expect(await reclaimFinishedScratch(profileFor(root, '0.2.0'))).toEqual([]);
    expect(await stat(workspace).catch(() => null)).not.toBeNull();
  });

  /* Archived means finished by construction, whatever state it stopped in. */
  test('an archived attempt loses its workspace whatever it stopped at', async () => {
    const root = await transactionRoot();
    const workspace = await attempt(
      root,
      'abandoned-0.1.0-aaaaaaaa-bbbb',
      'gates-running',
    );

    expect(await reclaimFinishedScratch(profileFor(root, '0.2.0'))).toEqual([workspace]);
  });

  /*
   * The sweep that runs when a transaction starts skips the version it runs, so a release that
   * had just ended held its clone and gate home until the next release began, and `status`
   * read the disk with that gigabyte on it. `bun run release` ends with a sweep that names no
   * version as current; a finished release is then its own subject, an unfinished one is not.
   */
  test('a sweep that runs no transaction gives back the release that just ended', async () => {
    const root = await transactionRoot();
    const ended = await attempt(root, '0.2.0', 'release-verified');
    const running = await attempt(root, '0.3.0', 'gates-running');

    expect(await reclaimFinishedScratch(profileFor(root, '0.2.0'))).toEqual([]);
    expect(await stat(ended).catch(() => null)).not.toBeNull();

    expect(
      await reclaimFinishedRelease({
        stateRoot: root,
        mirror: { enabled: false, remote: 'origin' },
      }),
    ).toEqual([ended]);
    expect(await stat(ended).catch(() => null)).toBeNull();
    expect(await stat(running).catch(() => null)).not.toBeNull();
  });

  /**
   * The clone was named and the cache home was not, so the growth continued at
   * a slower rate and looked solved: sixty-three gate homes reached 7.2 GB on a
   * disk that then stood at 100% with 1.1 GB free.
   */
  test('a verified transaction gives back its gate cache home too', async () => {
    const root = await transactionRoot();
    const workspace = await attempt(root, '0.1.0', 'release-verified');
    const home = await gateHome(root, '0.1.0');

    const reclaimed = await reclaimFinishedScratch(profileFor(root, '0.2.0'));

    expect(reclaimed).toEqual([home, workspace].sort());
    expect(await stat(home).catch(() => null)).toBeNull();
  });

  /**
   * Reclaimability is decided from the record, not from the presence of the
   * clone. Deciding it from the clone made a directory reclaimed once the
   * reason nothing else in it was ever reclaimed again — which is exactly how
   * sixty-three cache homes survived a sweep that ran on every release.
   */
  test('a transaction whose clone is already gone still gives back its cache', async () => {
    const root = await transactionRoot();
    await attempt(root, '0.1.0', 'release-verified');
    await rm(path.join(root, '0.1.0', 'workspace'), { recursive: true });
    const home = await gateHome(root, '0.1.0');

    expect(await reclaimFinishedScratch(profileFor(root, '0.2.0'))).toEqual([home]);
  });

  /* An unfinished transaction owns both: it may still resume. */
  test('an unfinished transaction keeps its cache home as well', async () => {
    const root = await transactionRoot();
    await attempt(root, '0.1.0', 'gates-running');
    const home = await gateHome(root, '0.1.0');

    expect(await reclaimFinishedScratch(profileFor(root, '0.2.0'))).toEqual([]);
    expect(await stat(home).catch(() => null)).not.toBeNull();
  });

  test('the running transaction never sweeps itself', async () => {
    const root = await transactionRoot();
    const workspace = await attempt(root, '0.2.0', 'release-verified');

    expect(await reclaimFinishedScratch(profileFor(root, '0.2.0'))).toEqual([]);
    expect(await stat(workspace).catch(() => null)).not.toBeNull();
  });

  /* A state nobody can read is not permission to delete somebody's workspace. */
  test('an unreadable state is left alone', async () => {
    const root = await transactionRoot();
    const workspace = await attempt(root, '0.1.0', null);

    expect(await reclaimFinishedScratch(profileFor(root, '0.2.0'))).toEqual([]);
    expect(await stat(workspace).catch(() => null)).not.toBeNull();
  });

  /**
   * The shape the first two sweeps walked past. Each of these directories is a
   * read-back taken to prove one step; the proof is the digest comparison in the
   * receipt, and the bytes compared are content-addressed in the origin.
   */
  test('a verified transaction gives back the copies it read back to verify', async () => {
    const root = await transactionRoot();
    await attempt(root, '0.1.0', 'release-verified');
    const copies = await verificationCopies(root, '0.1.0');

    const reclaimed = await reclaimFinishedScratch(profileFor(root, '0.2.0'));

    for (const copy of copies) {
      expect(reclaimed).toContain(copy);
      expect(await stat(copy).catch(() => null)).toBeNull();
    }
  });

  /* The evidence they were taken to produce is not scratch and stays. */
  test('the record those copies produced is kept', async () => {
    const root = await transactionRoot();
    await attempt(root, '0.1.0', 'release-verified');
    await verificationCopies(root, '0.1.0');
    await mirrorReceipt(root, '0.1.0');

    await reclaimFinishedScratch(profileFor(root, '0.2.0'));

    for (const kept of ['state.json', 'mirror.json']) {
      expect(await stat(path.join(root, '0.1.0', kept)).catch(() => null)).not.toBeNull();
    }
  });

  /**
   * Assets are the one class with a reader left after the verdict: the mirror
   * uploads from them, and it runs after the receipt exists. Removing them on
   * `release-verified` alone would break the step that has not run yet.
   */
  test('a verified transaction that has not mirrored keeps what the mirror uploads', async () => {
    const root = await transactionRoot();
    await attempt(root, '0.1.0', 'release-verified');
    const assets = await packedAssets(root, '0.1.0');

    expect(await reclaimFinishedScratch(profileFor(root, '0.2.0'))).not.toContain(assets);
    expect(await stat(assets).catch(() => null)).not.toBeNull();
  });

  test('once the mirror has run, what it uploaded goes too', async () => {
    const root = await transactionRoot();
    await attempt(root, '0.1.0', 'release-verified');
    const assets = await packedAssets(root, '0.1.0');
    await mirrorReceipt(root, '0.1.0');

    expect(await reclaimFinishedScratch(profileFor(root, '0.2.0'))).toContain(assets);
    expect(await stat(assets).catch(() => null)).toBeNull();
  });

  /**
   * An owner that does not mirror has no transaction waiting to be mirrored, so
   * `mirror.json` will never appear and waiting for it would pin those bytes
   * for the life of the machine.
   */
  test('an owner that does not mirror is not made to wait for a mirror receipt', async () => {
    const root = await transactionRoot();
    await attempt(root, '0.1.0', 'release-verified');
    const assets = await packedAssets(root, '0.1.0');

    const reclaimed = await reclaimFinishedScratch(
      profileFor(root, '0.2.0', { enabled: false }),
    );

    expect(reclaimed).toContain(assets);
  });

  /**
   * Abandoning is refused once anything was published, so an archive is an
   * attempt that produced no version for anyone to upload — it will never be
   * mirrored, and waiting for a receipt it cannot get pins it forever.
   */
  test('an archived attempt is never waiting to be mirrored', async () => {
    const root = await transactionRoot();
    await attempt(root, 'abandoned-0.1.0-aaaaaaaa-bbbb', 'gates-running');
    const assets = await packedAssets(root, 'abandoned-0.1.0-aaaaaaaa-bbbb');

    expect(await reclaimFinishedScratch(profileFor(root, '0.2.0'))).toContain(assets);
  });

  /**
   * A profile left over from the previous release agrees with itself perfectly:
   * its version matches the version at its own sealed commit, so the check
   * comparing those two passes. Running with one is silent and looks like
   * success — the transaction for that version is already verified, so it
   * replays the old receipt and exits zero, and an operator who bumped the
   * version and published has published nothing. What caught it here was
   * reading the profile by hand afterwards, which is not a check.
   */
  test('a profile sealed at something other than HEAD is refused, naming both', async () => {
    const sealed = { candidateSha: 'a'.repeat(40), version: '1.2.3' };
    const failure = refuseStaleCandidate(sealed, async () => `${'b'.repeat(40)}\n`);
    await expect(failure).rejects.toThrow('Sealed candidate is not what is checked out');
    await expect(failure).rejects.toThrow('aaaaaaaaaaaa');
    await expect(failure).rejects.toThrow('bbbbbbbbbbbb');
  });

  /* The half that keeps a correct release possible at all. */
  test('a profile sealed on the commit in front of it passes', async () => {
    const sealed = { candidateSha: 'a'.repeat(40), version: '1.2.3' };
    await expect(
      refuseStaleCandidate(sealed, async () => `${sealed.candidateSha}\n`),
    ).resolves.toBeUndefined();
  });

  /* An unfinished transaction owns every one of them: it may still resume. */
  test('an unfinished transaction keeps its copies and its assets', async () => {
    const root = await transactionRoot();
    await attempt(root, '0.1.0', 'gates-running');
    const copies = await verificationCopies(root, '0.1.0');
    const assets = await packedAssets(root, '0.1.0');
    await mirrorReceipt(root, '0.1.0');

    expect(await reclaimFinishedScratch(profileFor(root, '0.2.0'))).toEqual([]);
    for (const target of [...copies, assets]) {
      expect(await stat(target).catch(() => null)).not.toBeNull();
    }
  });
});
