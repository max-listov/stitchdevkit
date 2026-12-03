import { describe, expect, test } from 'bun:test';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { commit, git } from '../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { attestGate, declareGate } from '../release/test/fixtures/attested-gate.ts';
import { candidateGateProof } from '../src/accountability/attestation-check.ts';
import { commitGateDigest, gateInputDigest } from '../src/accountability/digests.ts';
import { excludedFromDigest } from '../src/accountability/gate-reuse.ts';
import { loadGateDeclaration } from '../src/accountability/inspect.ts';
import { devkitVersion as runningDevkitVersion } from '../src/devkit-version.ts';
import { gateReuseRefusal, gateToolIdentity } from '../src/gate-attestation.ts';

const tempRoot = temporaryRoots();
const devkitVersion = runningDevkitVersion();

/** A committed repository that declares its gate; returns its root and HEAD. */
async function repository(): Promise<{ root: string; head: string }> {
  const root = await tempRoot('candidate-gate-');
  await git(root, 'init', '--quiet', '-b', 'main');
  await declareGate(root);
  await Bun.write(path.join(root, 'src/index.ts'), 'export const value = 1;\n');
  await Bun.write(path.join(root, 'src/other.ts'), 'export const other = 1;\n');
  await Bun.write(path.join(root, 'docs/notes.md'), 'notes\n');
  await git(root, 'add', '.');
  await commit(root, 'initial');
  return { root, head: await git(root, 'rev-parse', 'HEAD') };
}

const proofOf = (root: string, candidate: string, version = devkitVersion) =>
  candidateGateProof({ root, candidate, devkitVersion: version });

/** The digest scope of the gate a root declares. */
async function scopeOf(root: string) {
  const declaration = await loadGateDeclaration(root);
  return {
    root: declaration.root,
    excludedPaths: excludedFromDigest(declaration),
    excludedPatterns: declaration.gate.impact.excludedPaths,
  };
}

describe('a release candidate is proven by its own gate', () => {
  test('no attestation, then a gate on the commit: refused, then proven', async () => {
    const { root, head } = await repository();
    expect(await proofOf(root, head)).toMatchObject({
      status: 'refused',
      code: 'absent',
    });
    const attestation = await attestGate(root);
    expect(await proofOf(root, head)).toEqual({
      status: 'proven',
      candidate: head,
      gateDigest: attestation.gateDigest,
      attestationDigest: attestation.attestationDigest,
    });
    /* An edit after the gate leaves the commit proven: the commit is judged, not the working tree. */
    await writeFile(path.join(root, 'src/index.ts'), 'export const value = 2;\n');
    expect((await proofOf(root, head)).status).toBe('proven');
  });

  test('a gate on uncommitted changes proves the commit that takes them as they are, and not a partial one', async () => {
    const { root } = await repository();
    await writeFile(path.join(root, 'src/index.ts'), 'export const value = 2;\n');
    await writeFile(path.join(root, 'src/other.ts'), 'export const other = 2;\n');
    await attestGate(root);
    await git(root, 'add', 'src/index.ts');
    await commit(root, 'one of the two');
    const partial = await git(root, 'rev-parse', 'HEAD');
    const refused = await proofOf(root, partial);
    expect(refused).toMatchObject({ status: 'refused', code: 'uncommitted' });
    expect(refused.status === 'refused' && refused.reason).toContain('src/other.ts');
    await git(root, 'add', 'src/other.ts');
    await commit(root, 'the other');
    expect((await proofOf(root, await git(root, 'rev-parse', 'HEAD'))).status).toBe(
      'proven',
    );
  });

  test('a gate on another commit does not prove this one, and an excluded path changes nothing', async () => {
    const { root, head } = await repository();
    await attestGate(root);
    await writeFile(path.join(root, 'docs/notes.md'), 'more notes\n');
    await git(root, 'add', 'docs/notes.md');
    await commit(root, 'documentation only');
    expect((await proofOf(root, await git(root, 'rev-parse', 'HEAD'))).status).toBe(
      'proven',
    );
    await writeFile(path.join(root, 'src/index.ts'), 'export const value = 3;\n');
    await git(root, 'add', 'src/index.ts');
    await commit(root, 'a source change');
    const next = await git(root, 'rev-parse', 'HEAD');
    expect(await proofOf(root, next)).toMatchObject({
      status: 'refused',
      code: 'other-commit',
      reason: `the gate ran on commit ${head.slice(0, 12)}, the candidate is ${next.slice(0, 12)}`,
    });
  });

  /*
   * `git status` does not show a file the index marks skip-worktree, while the gate reads its bytes:
   * an attestation then says the tree was clean on HEAD although the gate ran on other bytes.
   */
  test('a file the index hides from status does not pass for the commit', async () => {
    const { root, head } = await repository();
    await git(root, 'update-index', '--skip-worktree', 'src/index.ts');
    await writeFile(path.join(root, 'src/index.ts'), 'export const value = 4;\n');
    const attestation = await attestGate(root);
    expect(attestation.source).toMatchObject({ commit: head, dirty: false });
    expect(await proofOf(root, head)).toMatchObject({
      status: 'refused',
      code: 'uncommitted',
      reason: expect.stringContaining('files the index does not show as changed'),
    });
  });

  test('the DevKit the gate ran on is the DevKit that asks', async () => {
    const { root, head } = await repository();
    await attestGate(root, { devkitVersion: '0.0.1' });
    expect(await proofOf(root, head)).toMatchObject({
      status: 'refused',
      code: 'devkit-changed',
      reason: `the gate ran on DevKit 0.0.1, this command runs DevKit ${devkitVersion}`,
    });
    await attestGate(root, { quality: { witnessed: false } });
    expect(await proofOf(root, head)).toMatchObject({
      status: 'refused',
      code: 'devkit-unknown',
    });
    await attestGate(root, { devkitVersion: 'unknown' });
    expect(await proofOf(root, head, 'unknown')).toMatchObject({
      status: 'refused',
      code: 'devkit-unknown',
    });
  });

  test('another command list, another runtime or an unstable run proves nothing', async () => {
    const { root, head } = await repository();
    await attestGate(root, {
      change: (content) => ({ ...content, commands: ['bun run other'] }),
    });
    expect(await proofOf(root, head)).toMatchObject({ code: 'commands-changed' });
    await attestGate(root, {
      change: (content) => ({
        ...content,
        toolIdentity: { ...content.toolIdentity, version: '0.0.1' },
      }),
    });
    expect(await proofOf(root, head)).toMatchObject({ code: 'runtime-changed' });
    await attestGate(root, {
      change: (content) => ({ ...content, inputDigest: 'b'.repeat(64) }),
    });
    expect(await proofOf(root, head)).toMatchObject({ code: 'unstable' });
  });

  test('a damaged attestation is named, not trusted', async () => {
    const { root, head } = await repository();
    await attestGate(root);
    await writeFile(path.join(root, '.devkit/gates.json'), '{"schemaVersion":3}\n');
    expect(await proofOf(root, head)).toMatchObject({
      status: 'refused',
      code: 'absent',
      reason: expect.stringContaining('cannot be used'),
    });
  });
  /*
   * A checkout of the commit is what the gate would have read: line endings and filters from the
   * commit's own attributes, a link as its target, any name a path can have, a root below the
   * top of its repository. The working tree that differs from it in every one of those ways does
   * not move the commit's digest.
   */
  test('the digest of a commit is the digest of a fresh checkout of it', async () => {
    const base = await tempRoot('candidate-gate-checkout-');
    const top = path.join(base, 'repository');
    const root = path.join(top, 'app');
    await git(base, 'init', '--quiet', '-b', 'main', top);
    await mkdir(root, { recursive: true });
    await declareGate(root);
    await writeFile(path.join(top, '.gitattributes'), '*.txt text eol=crlf\n');
    await Bun.write(path.join(root, 'src/lines.txt'), 'one\ntwo\n');
    await Bun.write(path.join(root, 'src/sp ace é.md'), 'named\n');
    await Bun.write(path.join(root, 'src/empty.ts'), '');
    await symlink('lines.txt', path.join(root, 'src/link'));
    await Bun.write(path.join(root, 'docs/notes.md'), 'notes\n');
    await Bun.write(path.join(top, 'outside.ts'), 'export {};\n');
    await git(top, 'add', '.');
    await commit(top, 'initial');
    const head = await git(top, 'rev-parse', 'HEAD');
    /* A submodule where the gate does not read is no file of the gate. */
    await git(
      top,
      'update-index',
      '--add',
      '--cacheinfo',
      `160000,${head},app/docs/module`,
    );
    await commit(top, 'an excluded submodule');
    const candidate = await git(top, 'rev-parse', 'HEAD');
    const clone = path.join(base, 'clone');
    await git(base, 'clone', '--quiet', top, clone);
    const checkout = await gateInputDigest(await scopeOf(path.join(clone, 'app')));

    await rm(path.join(top, '.gitattributes'));
    await writeFile(path.join(root, 'src/sp ace é.md'), 'edited\n');
    const scope = await scopeOf(root);
    expect(await gateInputDigest(scope)).not.toBe(checkout);
    expect(await commitGateDigest({ ...scope, commit: candidate })).toBe(checkout);
  });

  test('a refusal names what the working tree holds beyond the candidate, not beyond HEAD', async () => {
    const { root, head } = await repository();
    await writeFile(path.join(root, 'src/index.ts'), 'export const value = 2;\n');
    await git(root, 'add', 'src/index.ts');
    await commit(root, 'a change after the candidate');
    await writeFile(path.join(root, 'src/new.ts'), 'export {};\n');
    await attestGate(root);
    const refused = await proofOf(root, head);
    expect(refused).toMatchObject({ status: 'refused', code: 'uncommitted' });
    expect(refused.status === 'refused' && refused.reason).toBe(
      `the gate ran on the working tree, which differs from ${head.slice(0, 12)} in src/index.ts, src/new.ts`,
    );
  });

  test('a gate on bytes neither the candidate nor the working tree holds is named so', async () => {
    const { root, head } = await repository();
    await attestGate(root, {
      change: (content) => ({
        ...content,
        gateDigest: 'c'.repeat(64),
        inputDigest: 'c'.repeat(64),
      }),
    });
    expect(await proofOf(root, head)).toMatchObject({
      status: 'refused',
      code: 'changed',
    });
  });

  test('a gate run is not reused by another DevKit', async () => {
    const { root } = await repository();
    const attestation = await attestGate(root, { devkitVersion: '0.0.1' });
    const reuse = {
      attestation,
      gateDigest: attestation.gateDigest,
      commands: attestation.commands,
      toolIdentity: gateToolIdentity(),
    };
    expect(gateReuseRefusal({ ...reuse, devkitVersion: '0.0.1' })).toBeNull();
    expect(gateReuseRefusal({ ...reuse, devkitVersion })).toBe(
      `DevKit changed from 0.0.1 to ${devkitVersion}`,
    );
  });
});
