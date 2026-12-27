import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import {
  answeredCommands,
  realCommands,
  releaseRepository,
  stageContext,
  startsWith,
} from '../../../../test/fixtures/release-stage-world.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  adoptCandidate,
  candidateBranch,
  checkoutGit,
} from '../src/library/candidate.ts';
import {
  type LibraryReleaseDeclaration,
  libraryDeclarationRefusal,
  type NodeSignedAssets,
  type WorkflowUnsignedAssets,
} from '../src/library/contract.ts';
import {
  resolveLibraryTags,
  runLibraryRelease,
  runLibraryStage,
} from '../src/library/release.ts';
import { libraryReleaseStages } from '../src/library/stage-plan.ts';
import {
  type ConductedPublication,
  type ConductedTransition,
  publicationObserveArgv,
} from '../src/publication/conductor.ts';
import { runPublicationObserve } from '../src/publication/observe-cli.ts';
import { readPublicationRuns } from '../src/publication/runs-read.ts';
import {
  checkout,
  declaration,
  fresh,
  manifests,
  pinned,
  VERSION,
  verifyUnder,
} from './fixtures/library-declaration.ts';

const tempRoot = temporaryRoots();

describe('the stages of a library release follow from what it declares', () => {
  test('proofs start before the node proves and settle after; the forge order is the declared one', () => {
    const names = (d: LibraryReleaseDeclaration) =>
      libraryReleaseStages(d, { version: VERSION }).map((stage) => stage.name);
    expect(names(declaration())).toEqual([
      'candidate',
      'ci',
      'gate',
      'evidence',
      'commit',
      'tag',
      'push',
      'assemble',
      'github-release',
      'npm',
      'verify',
      'publish-release',
      'rollout',
    ]);
    const workflowBuilt: WorkflowUnsignedAssets = {
      builtOn: 'workflow',
      signer: { kind: 'none' },
      archives: { kind: 'workflow-artifact', name: 'packages' },
    };
    const byTagPush: LibraryReleaseDeclaration = {
      ...declaration(),
      proofs: [
        {
          kind: 'node-receipt',
          stage: 'gate',
          command: ['bun', 'run', 'check'],
          receipt: fresh,
        },
      ],
      assets: workflowBuilt,
      githubRelease: { order: 'npm-first' },
      npm: { kind: 'tag-push', workflow: 'release.yml' },
      after: [],
    };
    expect(names(byTagPush)).toEqual([
      'candidate',
      'gate',
      'commit',
      'tag',
      'push',
      'npm',
      'verify',
    ]);
    expect(
      names({ ...byTagPush, githubRelease: { order: 'draft-first', openedBy: 'stage' } }),
    ).toEqual([
      'candidate',
      'gate',
      'commit',
      'tag',
      'push',
      'npm',
      'verify',
      'publish-release',
    ]);
    expect(
      libraryReleaseStages(declaration(), { version: VERSION, messageFile: '/m.txt' })[0]
        ?.command,
    ).toEqual([
      'bun',
      'scripts/release/stage.ts',
      'candidate',
      VERSION,
      '--message',
      '/m.txt',
    ]);
  });

  test('each tag carries its packages at their own versions, with npm’s archive names', async () => {
    const root = await checkout();
    const tags = await resolveLibraryTags(declaration(), { root, version: VERSION });
    expect(tags).toEqual([
      {
        name: 'v1.2.0',
        version: '1.2.0',
        latest: true,
        packages: [
          { name: 'example-lib', version: '1.2.0', archive: 'example-lib-1.2.0.tgz' },
          {
            name: '@example/client',
            version: '0.9.0',
            archive: 'example-client-0.9.0.tgz',
          },
        ],
      },
      {
        name: 'tools-v0.4.0',
        version: '0.4.0',
        latest: false,
        packages: [
          { name: 'example-tools', version: '0.4.0', archive: 'example-tools-0.4.0.tgz' },
        ],
      },
    ]);
  });

  test('a declaration whose stages collide, or whose unsigned assets claim a check, is refused by name', () => {
    expect(libraryDeclarationRefusal(declaration())).toBeNull();
    expect(
      libraryDeclarationRefusal({
        ...declaration(),
        after: [{ name: 'gate', run: async () => {} }],
      }),
    ).toStartWith('library-stage-repeated: gate');
    expect(
      libraryDeclarationRefusal({
        ...declaration(),
        after: [{ name: 'npm', run: async () => {} }],
      }),
    ).toStartWith('library-stage-reserved: npm');
    /* What the types refuse, reaching the primitive without them. */
    const unsignedWithCheck: LibraryReleaseDeclaration = Object.assign(declaration(), {
      assets: { ...declaration().assets, signer: { kind: 'none' } },
    });
    expect(libraryDeclarationRefusal(unsignedWithCheck)).toStartWith(
      'library-signer-unverified',
    );
    const nodeAssetsAfterNpm: LibraryReleaseDeclaration = Object.assign(declaration(), {
      githubRelease: { order: 'npm-first' },
    });
    expect(libraryDeclarationRefusal(nodeAssetsAfterNpm)).toStartWith(
      'library-order-unsupported',
    );
    const badReleaseTitle: LibraryReleaseDeclaration = Object.assign(declaration(), {
      releaseTitle: 'not-a-function',
    });
    expect(libraryDeclarationRefusal(badReleaseTitle)).toStartWith(
      'library-release-title-invalid',
    );
  });

  test('two tags of one name, two latest releases or a name npm refuses are refused before any proof', async () => {
    const [lead, tools] = declaration().tags;
    if (lead === undefined || tools === undefined)
      throw new Error('the fixture has two tags');
    const refused: [LibraryReleaseDeclaration, string][] = [
      [
        { ...declaration(), tags: [lead, { ...tools, prefix: 'v' }] },
        'library-tag-repeated: two tags are named v<version>',
      ],
      [
        { ...declaration(), tags: [lead, { ...tools, latest: true }] },
        'library-latest-repeated: v<version>, tools-v<version>',
      ],
      [
        {
          ...declaration(),
          tags: [lead, { ...tools, packages: [{ name: 'Example Tools!' }] }],
        },
        'library-package-name-invalid: "Example Tools!"',
      ],
    ];
    /* Resolving the tags alone, without the declaration's refusal, refuses a repeated name too. */
    await expect(
      resolveLibraryTags(
        {
          ...declaration(),
          tags: [lead, { ...tools, prefix: 'v', packages: [{ name: 'example-tools' }] }],
        },
        { root: await checkout(), version: VERSION },
      ),
    ).rejects.toThrow('library-tag-repeated: two tags are named v1.2.0');
    for (const [refusedDeclaration, code] of refused) {
      expect(libraryDeclarationRefusal(refusedDeclaration)).toStartWith(code);
      const ran: string[] = [];
      const outcome = await runLibraryRelease(refusedDeclaration, {
        root: await checkout(),
        version: VERSION,
        run: async (command) => {
          ran.push(command.join(' '));
          return 0;
        },
      });
      expect(outcome).toEqual({ refusal: expect.stringContaining(code) });
      expect(ran).toEqual([]);
      const ctx = stageContext(
        '/checkout',
        answeredCommands(() => undefined).commands,
        VERSION,
      );
      await expect(runLibraryStage(refusedDeclaration, ctx, 'gate')).rejects.toThrow(
        code,
      );
    }
  });
});

/*
 * What the types refuse, kept compiling as refusals: a line below that stops being an error makes
 * the package's typecheck red.
 */
export const REFUSED_BY_TYPES: readonly unknown[] = [
  // @ts-expect-error a release proved by nothing does not compile
  { ...declaration(), proofs: [] } satisfies LibraryReleaseDeclaration,
  {
    ...declaration(),
    // @ts-expect-error a tag that publishes no package does not compile
    tags: [{ prefix: 'v', packages: [], latest: true }],
  } satisfies LibraryReleaseDeclaration,
  {
    builtOn: 'workflow',
    signer: { kind: 'none' },
    archives: { kind: 'release-asset' },
    // @ts-expect-error unsigned assets have no signature to check, so a foreign signer is not applicable
    verify: verifyUnder(pinned.publicKeyPem),
  } satisfies WorkflowUnsignedAssets,
  {
    builtOn: 'node',
    stage: 'assemble',
    // @ts-expect-error assets the node signs are signed by its own key, not a workflow secret
    signer: { kind: 'workflow-secret', keyId: 'k', secret: 'S' },
    build: async () => {},
    directory: () => 'dist',
    notes: async () => '',
    verify: verifyUnder(pinned.publicKeyPem),
  } satisfies NodeSignedAssets,
];

describe('nothing proves a release but what it declares', () => {
  test('a declaration without a proof is refused before any stage runs', async () => {
    const unproved: LibraryReleaseDeclaration = Object.assign(declaration(), {
      proofs: [],
    });
    expect(libraryDeclarationRefusal(unproved)).toStartWith('library-proof-missing');
    const ran: string[] = [];
    const outcome = await runLibraryRelease(unproved, {
      root: await checkout(),
      version: VERSION,
      run: async (command) => {
        ran.push(command.join(' '));
        return 0;
      },
    });
    expect(outcome).toEqual({
      refusal: expect.stringContaining('library-proof-missing'),
    });
    expect(ran).toEqual([]);
    const ctx = stageContext(
      '/checkout',
      answeredCommands(() => undefined).commands,
      VERSION,
    );
    await expect(runLibraryStage(unproved, ctx, 'tag')).rejects.toThrow(
      'library-proof-missing',
    );
  });
});

describe('a whole library release', () => {
  test('runs every stage as its own process and journals the run under its first tag', async () => {
    const world = await releaseRepository(await tempRoot('library-whole-'));
    await manifests(world.root);
    const ran: string[] = [];
    const journaled: { identity: unknown; tag: unknown; stage: string; state: string }[] =
      [];
    const outcome = await runLibraryRelease(declaration(), {
      root: world.root,
      version: VERSION,
      messageFile: world.messageFile,
      journal: async (publication, transition) => {
        journaled.push({
          identity: publication.identity,
          tag: publication.tag,
          stage: transition.stage,
          state: transition.state,
        });
        return null;
      },
      report: () => {},
      run: async (command) => {
        const stageName = command[2] ?? '';
        ran.push(command.slice(1, 4).join(' '));
        if (stageName === 'commit') await adoptCandidate(checkoutGit(world.root));
        if (stageName === 'tag') {
          await git(world.root, 'tag', '-a', 'v1.2.0', '-m', 'example v1.2.0', 'HEAD');
          await git(
            world.root,
            'tag',
            '-a',
            'tools-v0.4.0',
            '-m',
            'example tools-v0.4.0',
            'HEAD',
          );
        }
        return 0;
      },
    });
    expect(outcome).toMatchObject({ state: 'verified', failedStage: null });
    expect(ran[0]).toBe(`scripts/release/stage.ts candidate ${VERSION}`);
    expect(ran.at(-1)).toBe(`scripts/release/stage.ts rollout ${VERSION}`);
    expect(journaled[0]).toMatchObject({
      identity: { projectId: 'example-lib', registry: 'npm', packageName: 'example-lib' },
      tag: 'v1.2.0',
    });
    expect(
      journaled.filter((entry) => entry.state === 'verified').map((entry) => entry.stage),
    ).toEqual(['rollout']);
  });

  test('pins one prepared candidate SHA across journal, push, proofs and tag, and refuses edits before push', async () => {
    const shaFromArgs = (command: readonly string[]) => {
      const idx = command.indexOf('--candidate');
      return idx >= 0 ? command[idx + 1] : undefined;
    };
    const msgFromArgs = (command: readonly string[]) => {
      const idx = command.indexOf('--message');
      return idx >= 0 ? command[idx + 1] : undefined;
    };

    /* Unchanged checkout: journal, pushed candidate branch, workflow proof, commit and tag all share SHA A. */
    const cleanWorld = await releaseRepository(await tempRoot('library-pinned-ok-'));
    await manifests(cleanWorld.root);
    const decl = declaration();
    let journalSha: string | null = null;
    const stageShas: Record<string, string | undefined> = {};
    const stageCommands = realCommands(cleanWorld.root, (argv) => {
      if (
        startsWith(argv, 'gh', 'api') &&
        (argv[2] ?? '').includes('/actions/workflows/')
      )
        return {
          stdout: JSON.stringify({
            total_count: 1,
            workflow_runs: [
              {
                id: 71,
                head_sha: journalSha ?? '',
                status: 'completed',
                conclusion: 'success',
              },
            ],
          }),
        };
      return undefined;
    });
    const okOutcome = await runLibraryRelease(decl, {
      root: cleanWorld.root,
      version: VERSION,
      messageFile: cleanWorld.messageFile,
      journal: async (publication) => {
        journalSha ??= publication.sha;
        return null;
      },
      report: () => {},
      run: async (command) => {
        const stageName = command[2] ?? '';
        stageShas[stageName] = shaFromArgs(command);
        if (
          ['candidate', 'ci', 'gate', 'evidence', 'commit', 'tag', 'push'].includes(
            stageName,
          )
        ) {
          await runLibraryStage(
            decl,
            stageContext(cleanWorld.root, stageCommands.commands, VERSION),
            stageName,
            {
              verifyOrigin: async () => {},
              ...(msgFromArgs(command) === undefined
                ? {}
                : { messageFile: msgFromArgs(command) }),
              ...(shaFromArgs(command) === undefined
                ? {}
                : { candidateSha: shaFromArgs(command) }),
            },
          );
        }
        return 0;
      },
    });
    expect(okOutcome).toMatchObject({ state: 'verified', failedStage: null });
    expect(journalSha).toMatch(/^[0-9a-f]{40}$/);
    const expectedJournalSha = String(journalSha);
    for (const pinned of ['candidate', 'ci', 'evidence', 'commit', 'tag', 'push'])
      expect(stageShas[pinned]).toBe(expectedJournalSha);
    expect(stageShas.gate).toBeUndefined();
    expect(await git(cleanWorld.origin, 'rev-parse', 'refs/heads/main')).toBe(
      expectedJournalSha,
    );
    expect(await git(cleanWorld.origin, 'rev-parse', 'refs/tags/v1.2.0^{commit}')).toBe(
      expectedJournalSha,
    );
    expect(
      await git(cleanWorld.origin, 'rev-parse', 'refs/tags/tools-v0.4.0^{commit}'),
    ).toBe(expectedJournalSha);

    /* File edit between journal open and candidate stage refuses BEFORE git push (zero push of SHA B). */
    const driftedWorld = await releaseRepository(await tempRoot('library-pinned-drift-'));
    await manifests(driftedWorld.root);
    let driftedJournalSha: string | null = null;
    const driftStageCommands = realCommands(driftedWorld.root);
    let candidateError: string | null = null;
    const driftOutcome = await runLibraryRelease(decl, {
      root: driftedWorld.root,
      version: VERSION,
      messageFile: driftedWorld.messageFile,
      journal: async (publication) => {
        if (driftedJournalSha === null) {
          driftedJournalSha = publication.sha;
          await writeFile(
            path.join(driftedWorld.root, 'packages/a/a.ts'),
            'edited-after-journal\n',
          );
        }
        return null;
      },
      report: () => {},
      run: async (command) => {
        const stageName = command[2] ?? '';
        try {
          await runLibraryStage(
            decl,
            stageContext(driftedWorld.root, driftStageCommands.commands, VERSION),
            stageName,
            {
              verifyOrigin: async () => {},
              ...(msgFromArgs(command) === undefined
                ? {}
                : { messageFile: msgFromArgs(command) }),
              ...(shaFromArgs(command) === undefined
                ? {}
                : { candidateSha: shaFromArgs(command) }),
            },
          );
          return 0;
        } catch (error) {
          candidateError = error instanceof Error ? error.message : String(error);
          return 1;
        }
      },
    });
    expect(driftOutcome).toMatchObject({ state: 'failed', failedStage: 'candidate' });
    expect(String(candidateError)).toContain('release-candidate-moved');
    expect(driftStageCommands.asked.some((argv) => startsWith(argv, 'git', 'push'))).toBe(
      false,
    );
    expect(
      await git(driftedWorld.origin, 'for-each-ref', 'refs/heads/release-candidate'),
    ).toBe('');
    expect(candidateBranch(VERSION, driftedJournalSha ?? '')).toStartWith(
      `release-candidate/${VERSION}-`,
    );
  });

  test('refuses post-push stages when HEAD moved to clean commit B while the release tag points to A, and runs when HEAD is A', async () => {
    const world = await releaseRepository(await tempRoot('library-post-push-pin-'));
    await manifests(world.root);
    const baseDecl = declaration();
    if (baseDecl.assets.builtOn !== 'node')
      throw new Error('the fixture builds assets on the node');
    let assembleCalls = 0;
    let rolloutCalls = 0;
    const decl: LibraryReleaseDeclaration = {
      ...baseDecl,
      assets: {
        ...baseDecl.assets,
        build: async () => {
          assembleCalls += 1;
        },
      },
      after: [
        {
          name: 'rollout',
          run: async () => {
            rolloutCalls += 1;
          },
        },
      ],
    };

    /* Commit candidate A and tag both release tags on A. */
    await git(world.root, 'add', '--all');
    await git(world.root, 'commit', '-m', 'release A');
    const shaA = await git(world.root, 'rev-parse', 'HEAD');
    await git(world.root, 'tag', '-a', 'v1.2.0', '-m', 'example v1.2.0', shaA);
    await git(
      world.root,
      'tag',
      '-a',
      'tools-v0.4.0',
      '-m',
      'example tools-v0.4.0',
      shaA,
    );

    /* Positive control (single-stage entry): HEAD on A matches tags on A -> assemble runs. */
    await runLibraryStage(
      decl,
      stageContext(world.root, realCommands(world.root).commands, VERSION),
      'assemble',
    );
    expect(assembleCalls).toBe(1);

    /* Move HEAD to clean commit B with the same version while tags still point to A. */
    await writeFile(path.join(world.root, 'packages/a/a.ts'), 'changed-in-commit-B\n');
    await git(world.root, 'add', '--all');
    await git(world.root, 'commit', '-m', 'clean commit B');
    const shaB = await git(world.root, 'rev-parse', 'HEAD');
    expect(shaB).not.toBe(shaA);

    /* Negative control (single-stage entry): every post-push stage refuses before executing. */
    const refusedStages: readonly string[] = [
      'assemble',
      'github-release',
      'npm',
      'verify',
      'publish-release',
      'rollout',
    ];
    for (const stage of refusedStages) {
      const stageCommands = realCommands(world.root);
      let caught: Error | null = null;
      try {
        await runLibraryStage(
          decl,
          stageContext(world.root, stageCommands.commands, VERSION),
          stage,
        );
      } catch (error) {
        caught = error instanceof Error ? error : new Error(String(error));
      }
      expect(caught).not.toBeNull();
      expect(caught?.message).toContain('release-candidate-moved');
      expect(caught?.message).toContain(shaA);
      expect(caught?.message).toContain(shaB);
      expect(stageCommands.asked.some((argv) => argv[0] === 'gh')).toBe(false);
    }
    expect(assembleCalls).toBe(1);
    expect(rolloutCalls).toBe(0);

    /* Negative control (conductor): HEAD moves to clean commit B right after push -> refuses before invoking assemble. */
    const conductorWorld = await releaseRepository(
      await tempRoot('library-conductor-post-push-'),
    );
    await manifests(conductorWorld.root);
    await git(conductorWorld.root, 'add', '--all');
    await git(conductorWorld.root, 'commit', '-m', 'release A');
    const conductorShaA = await git(conductorWorld.root, 'rev-parse', 'HEAD');
    await git(
      conductorWorld.root,
      'tag',
      '-a',
      'v1.2.0',
      '-m',
      'example v1.2.0',
      conductorShaA,
    );
    await git(
      conductorWorld.root,
      'tag',
      '-a',
      'tools-v0.4.0',
      '-m',
      'example tools-v0.4.0',
      conductorShaA,
    );
    let conductorShaB = '';
    const invokedStages: string[] = [];
    const journalMessages: string[] = [];
    const refusedOutcome = await runLibraryRelease(decl, {
      root: conductorWorld.root,
      version: VERSION,
      journal: async (_publication, transition) => {
        if (transition.detail !== undefined) journalMessages.push(transition.detail);
        return null;
      },
      report: (line) => {
        journalMessages.push(line);
      },
      run: async (command) => {
        const stageName = command[2] ?? '';
        invokedStages.push(stageName);
        if (stageName === 'push') {
          await writeFile(
            path.join(conductorWorld.root, 'packages/a/a.ts'),
            'commit-B-after-push\n',
          );
          await git(conductorWorld.root, 'add', '--all');
          await git(conductorWorld.root, 'commit', '-m', 'clean commit B after push');
          conductorShaB = await git(conductorWorld.root, 'rev-parse', 'HEAD');
        }
        return 0;
      },
    });
    expect(refusedOutcome).toMatchObject({ state: 'failed', failedStage: 'assemble' });
    expect(invokedStages).not.toContain('assemble');
    expect(journalMessages.join('\n')).toContain('release-candidate-moved');
    expect(journalMessages.join('\n')).toContain(conductorShaA);
    expect(journalMessages.join('\n')).toContain(conductorShaB);

    /* Positive control (conductor): resetting HEAD back to A allows assemble and the full release to complete. */
    await git(conductorWorld.root, 'checkout', '--quiet', conductorShaA);
    const okStages: string[] = [];
    const okOutcome = await runLibraryRelease(decl, {
      root: conductorWorld.root,
      version: VERSION,
      journal: async () => null,
      report: () => {},
      run: async (command) => {
        okStages.push(command[2] ?? '');
        return 0;
      },
    });
    expect(okOutcome).toMatchObject({ state: 'verified', failedStage: null });
    expect(okStages).toContain('assemble');
  });

  test('carries declared releaseContent with summary and sets releaseUrl once the GitHub Release becomes public', async () => {
    const world = await releaseRepository(await tempRoot('library-content-url-'));
    await manifests(world.root);
    await writeFile(
      path.join(world.root, '.passport.json'),
      JSON.stringify({ identity: { repositoryId: 'owner/example-lib' } }),
    );
    await writeFile(
      path.join(world.root, 'package.json'),
      JSON.stringify({
        name: 'example-lib',
        version: VERSION,
        releaseUnits: [
          {
            id: 'example-lib',
            kind: 'package',
            manifest: 'package.json',
            changelog: 'CHANGELOG.md',
            tagPrefix: 'v',
            shippingPaths: ['packages/a'],
            targets: ['npm'],
            members: [],
            zeroMajorBreaking: 'minor',
          },
        ],
      }),
    );
    await writeFile(
      path.join(world.root, 'CHANGELOG.md'),
      `# Changelog\n\n## ${VERSION} — 2026-12-05\n\nShip declared changelog summary and release URLs for library publications.\n\n- Record per-stage durations and public release links.\n`,
    );
    await git(world.root, 'add', '--all');
    await git(world.root, 'commit', '-m', 'add release unit and changelog');

    const observed: Array<{
      stage: string;
      state: string;
      releaseUrl: string | null;
      releaseContent: unknown;
    }> = [];
    const outcome = await runLibraryRelease(declaration(), {
      root: world.root,
      version: VERSION,
      journal: async (pub, transition) => {
        observed.push({
          stage: transition.stage,
          state: transition.state,
          releaseUrl: pub.releaseUrl,
          releaseContent: pub.releaseContent,
        });
        return null;
      },
      report: () => {},
      run: async (command) => {
        const stageName = command[2] ?? '';
        if (stageName === 'tag') {
          await git(world.root, 'tag', '-a', 'v1.2.0', '-m', 'example v1.2.0', 'HEAD');
          await git(
            world.root,
            'tag',
            '-a',
            'tools-v0.4.0',
            '-m',
            'example tools-v0.4.0',
            'HEAD',
          );
        }
        return 0;
      },
    });
    expect(outcome).toMatchObject({ state: 'verified', failedStage: null });
    const verifiedEvent = observed.find((entry) => entry.state === 'verified');
    expect(verifiedEvent?.releaseUrl).toBe(
      `https://github.com/owner/example-lib/releases/tag/v${VERSION}`,
    );
    expect(verifiedEvent?.releaseContent).toMatchObject({
      status: 'declared',
      repositoryId: 'owner/example-lib',
      units: [
        {
          version: VERSION,
          summary:
            'Ship declared changelog summary and release URLs for library publications.',
        },
      ],
    });
    /* Before publish-release succeeds, releaseUrl stays null. */
    const npmDone = observed.find((entry) => entry.stage === 'npm');
    expect(npmDone?.releaseUrl).toBeNull();

    /* Negative control: failing before publish-release never emits a public releaseUrl. */
    const failedObserved: Array<string | null> = [];
    const failed = await runLibraryRelease(declaration(), {
      root: world.root,
      version: VERSION,
      journal: async (pub) => {
        failedObserved.push(pub.releaseUrl);
        return null;
      },
      report: () => {},
      run: async (command) => (command[2] === 'verify' ? 1 : 0),
    });
    expect(failed).toMatchObject({ state: 'failed', failedStage: 'verify' });
    expect(failedObserved.every((url) => url === null)).toBe(true);

    /* Negative control: declared releaseUnits with missing changelog notes refuses before stage 1. */
    await writeFile(path.join(world.root, 'CHANGELOG.md'), '# Changelog\n');
    await git(world.root, 'add', 'CHANGELOG.md');
    await git(world.root, 'commit', '-m', 'remove version notes');
    const ran: string[] = [];
    const refused = await runLibraryRelease(declaration(), {
      root: world.root,
      version: VERSION,
      journal: async () => null,
      report: () => {},
      run: async (command) => {
        ran.push(command.join(' '));
        return 0;
      },
    });
    expect(refused).toEqual({
      refusal: expect.stringContaining('release-content-notes-not-declared'),
    });
    expect(ran).toEqual([]);
  });

  test('runs a public-source library release without .passport.json and refuses conflicting or corrupt passports and missing summaries before stage 1', async () => {
    const world = await releaseRepository(await tempRoot('library-public-no-passport-'));
    const ledger = await tempRoot('library-public-no-passport-ledger-');
    await manifests(world.root);
    await writeFile(
      path.join(world.root, 'package.json'),
      JSON.stringify({
        name: 'example-lib',
        version: VERSION,
        releaseUnits: [
          {
            id: 'example-lib',
            kind: 'package',
            manifest: 'package.json',
            changelog: 'CHANGELOG.md',
            tagPrefix: 'v',
            shippingPaths: ['packages/a'],
            targets: ['npm'],
            members: [],
            zeroMajorBreaking: 'minor',
          },
        ],
      }),
    );
    await writeFile(
      path.join(world.root, 'CHANGELOG.md'),
      `# Changelog\n\n## ${VERSION} — 2026-12-06\n\nSupport public library source checkouts without committing a repository passport.\n\n- Derive repositoryId from declaration.forge.repository when .passport.json is absent.\n`,
    );
    await git(world.root, 'add', '--all');
    await git(world.root, 'commit', '-m', 'public source release unit without passport');

    const argvs: string[][] = [];
    const journal = async (
      pub: ConductedPublication,
      transition: ConductedTransition,
    ): Promise<string | null> => {
      argvs.push(publicationObserveArgv(pub, transition));
      return null;
    };
    const outcome = await runLibraryRelease(declaration(), {
      root: world.root,
      version: VERSION,
      publicationRoot: ledger,
      actor: {
        kind: 'agent',
        harness: 'ExampleHarness',
        model: 'example-model-1',
        address: 'node-a:session-1',
        title: 'Release Test',
      },
      journal,
      report: () => {},
      run: async (command) => {
        const stageName = command[2] ?? '';
        if (stageName === 'tag') {
          await git(world.root, 'tag', '-a', 'v1.2.0', '-m', 'example v1.2.0', 'HEAD');
          await git(
            world.root,
            'tag',
            '-a',
            'tools-v0.4.0',
            '-m',
            'example tools-v0.4.0',
            'HEAD',
          );
        }
        return 0;
      },
    });
    expect(outcome).toMatchObject({ state: 'verified', failedStage: null });
    for (const argv of argvs) {
      expect(
        await runPublicationObserve({
          args: ['--root', ledger, ...argv.slice(1)],
          write: () => {},
        }),
      ).toBe(0);
    }
    const page = await readPublicationRuns({ root: ledger, limit: 100 });
    if (page.status !== 'ok') throw new Error(`ledger page unreadable: ${page.status}`);
    expect(page.complete).toBe(true);
    expect(page.runs).toHaveLength(1);
    const recorded = page.runs[0];
    expect(recorded?.state).toBe('verified');
    expect(recorded?.releaseContent).toMatchObject({
      status: 'declared',
      repositoryId: 'owner/example-lib',
      units: [
        {
          version: VERSION,
          summary:
            'Support public library source checkouts without committing a repository passport.',
        },
      ],
    });
    expect(recorded?.durationMs).toBeGreaterThanOrEqual(0);
    expect(recorded?.timing).toMatchObject({
      totalMs: recorded?.durationMs,
    });
    expect(recorded?.actor).toEqual({
      kind: 'agent',
      harness: 'ExampleHarness',
      model: 'example-model-1',
      address: 'node-a:session-1',
      title: 'Release Test',
    });
    expect(recorded?.attemptNumber).toBe(1);
    expect(recorded?.evidence.release).toBe(
      `https://github.com/owner/example-lib/releases/tag/v${VERSION}`,
    );

    /* Negative control: missing summary paragraph in CHANGELOG.md refuses before stage 1. */
    await writeFile(
      path.join(world.root, 'CHANGELOG.md'),
      `# Changelog\n\n## ${VERSION} — 2026-12-06\n\n### Fixed\n\n- Bullet without a leading plain-text summary paragraph.\n`,
    );
    await git(world.root, 'add', 'CHANGELOG.md');
    await git(world.root, 'commit', '-m', 'drop summary paragraph');
    const summaryRefusedStages: string[] = [];
    const summaryRefused = await runLibraryRelease(declaration(), {
      root: world.root,
      version: VERSION,
      journal: async () => null,
      report: () => {},
      run: async (command) => {
        summaryRefusedStages.push(command.join(' '));
        return 0;
      },
    });
    expect(summaryRefused).toEqual({
      refusal: expect.stringContaining('release-content-summary-missing'),
    });
    expect(summaryRefusedStages).toEqual([]);

    /* Restore valid changelog, then prove conflicting .passport.json refuses before stage 1. */
    await writeFile(
      path.join(world.root, 'CHANGELOG.md'),
      `# Changelog\n\n## ${VERSION} — 2026-12-06\n\nSupport public library source checkouts without committing a repository passport.\n\n- Restore valid changelog.\n`,
    );
    await writeFile(
      path.join(world.root, '.passport.json'),
      JSON.stringify({ identity: { repositoryId: 'other/foreign-lib' } }),
    );
    await git(world.root, 'add', 'CHANGELOG.md', '.passport.json');
    await git(world.root, 'commit', '-m', 'add conflicting passport');
    const conflictStages: string[] = [];
    const conflictRefused = await runLibraryRelease(declaration(), {
      root: world.root,
      version: VERSION,
      journal: async () => null,
      report: () => {},
      run: async (command) => {
        conflictStages.push(command.join(' '));
        return 0;
      },
    });
    expect(conflictRefused).toEqual({
      refusal: expect.stringContaining('release-content-repository-id-mismatch'),
    });
    expect(conflictStages).toEqual([]);

    /* Negative control: corrupt .passport.json refuses before stage 1. */
    await writeFile(path.join(world.root, '.passport.json'), '{broken-json');
    await git(world.root, 'add', '.passport.json');
    await git(world.root, 'commit', '-m', 'corrupt passport');
    const corruptStages: string[] = [];
    const corruptRefused = await runLibraryRelease(declaration(), {
      root: world.root,
      version: VERSION,
      journal: async () => null,
      report: () => {},
      run: async (command) => {
        corruptStages.push(command.join(' '));
        return 0;
      },
    });
    expect(corruptRefused).toEqual({
      refusal: expect.stringContaining('release-content-passport-invalid'),
    });
    expect(corruptStages).toEqual([]);
  });
});
