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

    const unwitnessedStep = await attestGate(root, {
      quality: { witnessed: false },
      change: (content) => ({
        ...content,
        stepResults: [
          {
            name: 'check',
            command: content.commands[0] ?? 'bun test',
            stepDigest: 'a'.repeat(64),
            devkitVersion: '0.0.1',
            status: 'executed',
            qualityWitnessed: false,
          },
        ],
      }),
    });
    const unwitnessedReuse = {
      attestation: unwitnessedStep,
      gateDigest: unwitnessedStep.gateDigest,
      commands: unwitnessedStep.commands,
      toolIdentity: gateToolIdentity(),
    };
    expect(gateReuseRefusal({ ...unwitnessedReuse, devkitVersion: '0.0.1' })).toBeNull();
    expect(gateReuseRefusal({ ...unwitnessedReuse, devkitVersion })).toBe(
      `DevKit changed from 0.0.1 to ${devkitVersion}`,
    );

    const unwitnessedTopLevel = await attestGate(root, {
      quality: { witnessed: false },
      change: (content) => ({
        ...content,
        devkitVersion: '0.0.1',
      }),
    });
    expect(
      gateReuseRefusal({
        attestation: unwitnessedTopLevel,
        gateDigest: unwitnessedTopLevel.gateDigest,
        commands: unwitnessedTopLevel.commands,
        toolIdentity: gateToolIdentity(),
        devkitVersion: '0.0.1',
      }),
    ).toBeNull();
    expect(
      gateReuseRefusal({
        attestation: unwitnessedTopLevel,
        gateDigest: unwitnessedTopLevel.gateDigest,
        commands: unwitnessedTopLevel.commands,
        toolIdentity: gateToolIdentity(),
        devkitVersion,
      }),
    ).toBe(`DevKit changed from 0.0.1 to ${devkitVersion}`);

    const unwitnessedUnknown = await attestGate(root, {
      quality: { witnessed: false },
    });
    expect(
      gateReuseRefusal({
        attestation: unwitnessedUnknown,
        gateDigest: unwitnessedUnknown.gateDigest,
        commands: unwitnessedUnknown.commands,
        toolIdentity: gateToolIdentity(),
        devkitVersion,
      }),
    ).toContain('DevKit version of the recorded gate run is unknown');

    const unwitnessedMixed = await attestGate(root, {
      quality: { witnessed: false },
      change: (content) => ({
        ...content,
        devkitVersion,
        stepResults: [
          {
            name: 'check',
            command: content.commands[0] ?? 'bun test',
            stepDigest: 'a'.repeat(64),
            devkitVersion: '0.0.1',
            status: 'executed',
            qualityWitnessed: false,
          },
        ],
      }),
    });
    expect(
      gateReuseRefusal({
        attestation: unwitnessedMixed,
        gateDigest: unwitnessedMixed.gateDigest,
        commands: unwitnessedMixed.commands,
        toolIdentity: gateToolIdentity(),
        devkitVersion,
      }),
    ).toContain('disagree');
  });

  test('minimal identity/presentation passport proves candidate via verified stepResults or devkitVersion while non-minimal passports stay fail-closed', async () => {
    const minimalPassport = `${JSON.stringify({
      schemaVersion: 1,
      identity: {
        repositoryId: 'owner/client-app',
        project: 'client-app',
        productName: 'Client App',
      },
      presentation: { version: 1, icon: 'heroicons:building-office-2' },
    })}\n`;
    const ownPrivatePassport = `${JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'owner/internal-app', policy: 'own-private' },
    })}\n`;
    const rulesPassport = `${JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'owner/rules-app' },
      rules: { noBiomeProfile: 'a fixture', scan: { roots: ['src'] } },
    })}\n`;

    const { root } = await repository();
    await Bun.write(path.join(root, '.passport.json'), minimalPassport);
    await git(root, 'add', '.passport.json');
    await commit(root, 'add minimal client passport');
    const minimalHead = await git(root, 'rev-parse', 'HEAD');

    /* 1. stepResults-only attestation (as written by 0.306.1 steps-based gates) proves HEAD. */
    await attestGate(root, {
      quality: { witnessed: false },
      change: (content) => ({
        ...content,
        stepResults: content.commands.map((command, index) => ({
          name: `step-${index + 1}`,
          command,
          stepDigest: 'a'.repeat(64),
          devkitVersion,
          status: 'executed',
          qualityWitnessed: false,
        })),
      }),
    });
    expect(await proofOf(root, minimalHead)).toMatchObject({
      status: 'proven',
      candidate: minimalHead,
    });
    /* Working-tree passport edits after the gate do not break a proven commit. */
    await Bun.write(path.join(root, '.passport.json'), rulesPassport);
    expect(await proofOf(root, minimalHead)).toMatchObject({
      status: 'proven',
      candidate: minimalHead,
    });
    await Bun.write(path.join(root, '.passport.json'), minimalPassport);

    /* 2. Top-level devkitVersion-only attestation (legacy commands-only gate) proves HEAD. */
    await attestGate(root, {
      quality: { witnessed: false },
      change: (content) => ({ ...content, devkitVersion }),
    });
    expect(await proofOf(root, minimalHead)).toMatchObject({
      status: 'proven',
      candidate: minimalHead,
    });

    /* 3. Different devkitVersion in stepResults is refused with devkit-changed. */
    await attestGate(root, {
      quality: { witnessed: false },
      change: (content) => ({
        ...content,
        stepResults: content.commands.map((command, index) => ({
          name: `step-${index + 1}`,
          command,
          stepDigest: 'a'.repeat(64),
          devkitVersion: '0.0.1',
          status: 'executed',
          qualityWitnessed: false,
        })),
      }),
    });
    expect(await proofOf(root, minimalHead)).toMatchObject({
      status: 'refused',
      code: 'devkit-changed',
      reason: `the gate ran on DevKit 0.0.1, this command runs DevKit ${devkitVersion}`,
    });

    /* 4. Conflicting devkitVersion between top-level and stepResults is refused with devkit-changed. */
    await attestGate(root, {
      quality: { witnessed: false },
      change: (content) => ({
        ...content,
        devkitVersion,
        stepResults: content.commands.map((command, index) => ({
          name: `step-${index + 1}`,
          command,
          stepDigest: 'a'.repeat(64),
          devkitVersion: '0.0.1',
          status: 'executed',
          qualityWitnessed: false,
        })),
      }),
    });
    expect(await proofOf(root, minimalHead)).toMatchObject({
      status: 'refused',
      code: 'devkit-changed',
    });

    /* 5. Missing both stepResults and devkitVersion, or 'unknown', is refused with devkit-unknown. */
    await attestGate(root, { quality: { witnessed: false } });
    expect(await proofOf(root, minimalHead)).toMatchObject({
      status: 'refused',
      code: 'devkit-unknown',
    });
    await attestGate(root, {
      quality: { witnessed: false },
      change: (content) => ({
        ...content,
        stepResults: content.commands.map((command, index) => ({
          name: `step-${index + 1}`,
          command,
          stepDigest: 'a'.repeat(64),
          devkitVersion: 'unknown',
          status: 'executed',
          qualityWitnessed: false,
        })),
      }),
    });
    expect(await proofOf(root, minimalHead)).toMatchObject({
      status: 'refused',
      code: 'devkit-unknown',
    });
    await attestGate(root, {
      quality: { witnessed: false },
      change: (content) => ({ ...content, devkitVersion }),
    });
    expect(await proofOf(root, minimalHead, 'unknown')).toMatchObject({
      status: 'refused',
      code: 'devkit-unknown',
    });

    /* 6. Truncated stepResults (fewer entries than commands) is refused with devkit-unknown. */
    await attestGate(root, {
      quality: { witnessed: false },
      change: (content) => ({
        ...content,
        commands: ['bun run a', 'bun run b'],
        results: [
          { command: 'bun run a', exitCode: 0 },
          { command: 'bun run b', exitCode: 0 },
        ],
        stepResults: [
          {
            name: 'a',
            command: 'bun run a',
            stepDigest: 'a'.repeat(64),
            devkitVersion,
            status: 'executed',
            qualityWitnessed: false,
          },
        ],
      }),
    });
    expect(await proofOf(root, minimalHead)).toMatchObject({
      status: 'refused',
      code: 'devkit-unknown',
    });

    /* 6b. Multi-step (2-step) unwitnessed stepResults checks every step, not just stepResults[0]. */
    const multiStep = await repository();
    await Bun.write(
      path.join(multiStep.root, '.devkit/gate.json'),
      `${JSON.stringify({
        schemaVersion: 1,
        steps: [
          { name: 'typecheck', command: 'bun run check' },
          { name: 'test', command: 'bun test' },
        ],
        impact: { excludedPaths: ['docs/**'] },
      })}\n`,
    );
    await Bun.write(path.join(multiStep.root, '.passport.json'), minimalPassport);
    await git(multiStep.root, 'add', '.devkit/gate.json', '.passport.json');
    await commit(multiStep.root, 'two-step minimal client passport');
    const multiStepHead = await git(multiStep.root, 'rev-parse', 'HEAD');
    await attestGate(multiStep.root, {
      quality: { witnessed: false },
      change: (content) => ({
        ...content,
        stepResults: [
          {
            name: 'typecheck',
            command: 'bun run check',
            stepDigest: 'a'.repeat(64),
            devkitVersion,
            status: 'executed',
            qualityWitnessed: false,
          },
          {
            name: 'test',
            command: 'bun test',
            stepDigest: 'b'.repeat(64),
            devkitVersion: '0.0.1',
            status: 'executed',
            qualityWitnessed: false,
          },
        ],
      }),
    });
    expect(await proofOf(multiStep.root, multiStepHead)).toMatchObject({
      status: 'refused',
      code: 'devkit-changed',
    });
    await attestGate(multiStep.root, {
      quality: { witnessed: false },
      change: (content) => ({
        ...content,
        stepResults: [
          {
            name: 'typecheck',
            command: 'bun run check',
            stepDigest: 'a'.repeat(64),
            devkitVersion,
            status: 'executed',
            qualityWitnessed: false,
          },
          {
            name: 'test',
            command: 'bun test',
            stepDigest: 'b'.repeat(64),
            devkitVersion: 'unknown',
            status: 'executed',
            qualityWitnessed: false,
          },
        ],
      }),
    });
    expect(await proofOf(multiStep.root, multiStepHead)).toMatchObject({
      status: 'refused',
      code: 'devkit-unknown',
    });

    /* 6c. Downstream checks still execute on minimal-passport path (no early return after DevKit version match). */
    await attestGate(root, {
      quality: { witnessed: false },
      change: (content) => ({
        ...content,
        devkitVersion,
        commands: ['bun run other'],
      }),
    });
    expect(await proofOf(root, minimalHead)).toMatchObject({
      status: 'refused',
      code: 'commands-changed',
    });
    await Bun.write(path.join(root, 'src/index.ts'), 'export const value = 99;\n');
    await attestGate(root, {
      quality: { witnessed: false },
      change: (content) => ({ ...content, devkitVersion }),
    });
    expect(await proofOf(root, minimalHead)).toMatchObject({
      status: 'refused',
      code: 'uncommitted',
    });
    await Bun.write(path.join(root, 'src/index.ts'), 'export const value = 1;\n');

    /* 7. Negative controls: own-private, rules-bearing, and symlinked passports stay devkit-unknown,
     * and editing the working tree to a minimal passport cannot bypass a committed rules passport. */
    for (const passportText of [ownPrivatePassport, rulesPassport]) {
      await Bun.write(path.join(root, '.passport.json'), passportText);
      await git(root, 'add', '.passport.json');
      await commit(root, 'non-minimal passport');
      const nonMinimalHead = await git(root, 'rev-parse', 'HEAD');
      await attestGate(root, {
        quality: { witnessed: false },
        change: (content) => ({
          ...content,
          devkitVersion,
          stepResults: content.commands.map((command, index) => ({
            name: `step-${index + 1}`,
            command,
            stepDigest: 'a'.repeat(64),
            devkitVersion,
            status: 'executed',
            qualityWitnessed: false,
          })),
        }),
      });
      expect(await proofOf(root, nonMinimalHead)).toMatchObject({
        status: 'refused',
        code: 'devkit-unknown',
      });
      /* Even if working tree swaps .passport.json to minimal, committed nonMinimalHead still refuses. */
      await Bun.write(path.join(root, '.passport.json'), minimalPassport);
      expect(await proofOf(root, nonMinimalHead)).toMatchObject({
        status: 'refused',
        code: 'devkit-unknown',
      });
    }

    /* Symlinked .passport.json in commit refuses fail-closed. */
    await Bun.write(path.join(root, 'docs/passport-target.json'), minimalPassport);
    await rm(path.join(root, '.passport.json'));
    await symlink('docs/passport-target.json', path.join(root, '.passport.json'));
    await git(root, 'add', 'docs/passport-target.json', '.passport.json');
    await commit(root, 'symlinked passport');
    const symlinkHead = await git(root, 'rev-parse', 'HEAD');
    await attestGate(root, {
      quality: { witnessed: false },
      change: (content) => ({ ...content, devkitVersion }),
    });
    expect(await proofOf(root, symlinkHead)).toMatchObject({
      status: 'refused',
      code: 'devkit-unknown',
    });

    /* 8. Subdirectory consumer root (including pathspec metacharacters) resolves committed .passport.json via --full-tree + :(literal). */
    const base = await tempRoot('candidate-minimal-subdir-');
    const top = path.join(base, 'repo');
    const subRoot = path.join(top, 'apps/[tenant]');
    await git(base, 'init', '--quiet', '-b', 'main', top);
    await mkdir(subRoot, { recursive: true });
    await declareGate(subRoot);
    await Bun.write(path.join(subRoot, '.passport.json'), minimalPassport);
    await Bun.write(path.join(subRoot, 'src/index.ts'), 'export const x = 1;\n');
    await git(top, 'add', '.');
    await commit(top, 'subdir minimal client app');
    const subHead = await git(top, 'rev-parse', 'HEAD');
    await attestGate(subRoot, {
      quality: { witnessed: false },
      change: (content) => ({ ...content, devkitVersion }),
    });
    expect(await proofOf(subRoot, subHead)).toMatchObject({
      status: 'proven',
      candidate: subHead,
    });
  });
});
