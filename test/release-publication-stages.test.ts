import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ReleaseCommands } from 'stitchdevkit/release/library';
import { NPM_VISIBILITY_TIMEOUT_MS } from '../packages/sdk/release/src/library/npm-registry-wait.ts';
import { commandText, runFiniteCommand } from '../packages/sdk/src/command.ts';
import {
  INSTALLED_SYSTEMS,
  installedProgramName,
} from '../scripts/release/installed-program.ts';
import { HOST_DEVKIT_LOOKUP_SCRIPT, readNodeHold } from '../scripts/release/node-hold.ts';
import { publishSignedArchive } from '../scripts/release/npm-publish.ts';
import {
  assembleStage,
  DEFAULT_NODE_UPDATE_MAX_ATTEMPTS,
  DEFAULT_NODE_UPDATE_RETRY_DELAY_MS,
  nodeUpdateStage,
  releaseNotes,
} from '../scripts/release/publication-stages.ts';
import { runReleaseStage } from '../scripts/release/stage.ts';
import { trafficSwitchReleaseArtifacts } from '../scripts/release/traffic-switch-assets.ts';
import {
  githubReleaseStage,
  npmStage,
  publishReleaseStage,
  verifyStage,
} from './fixtures/devkit-release-stages.ts';
import { git } from './fixtures/git.ts';
import {
  answeredCommands,
  realCommands,
  releaseRepository,
  type StageAnswer,
  stageContext,
  startsWith,
} from './fixtures/release-stage-world.ts';
import { runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();
const REPOSITORY = 'owner/suite';
const TAG_SHA = 'a'.repeat(40);
const taggedCommands = (
  answers: (argv: readonly string[]) => StageAnswer | undefined = () => undefined,
) => {
  const stage = answeredCommands((argv) =>
    startsWith(argv, 'git', 'rev-parse') ? { stdout: TAG_SHA } : answers(argv),
  );
  return {
    ...stage,
    forgeAsked: () => stage.asked.filter((argv) => !startsWith(argv, 'git', 'rev-parse')),
  };
};
const ASSETS = [
  'SHA256SUMS',
  'SHA256SUMS.sig',
  'THIRD_PARTY_NOTICES.txt',
  'install.sh',
  'manifest.json',
  'stitchdevkit-1.0.1.tgz',
  ...trafficSwitchReleaseArtifacts('1.0.1').map((artifact) => artifact.name),
  ...INSTALLED_SYSTEMS.map((system) => installedProgramName('1.0.1', system)),
].sort();
const body = (name: string, generation = 1) => `${name} generation ${generation}\n`;
const digest = (text: string) =>
  `sha256:${createHash('sha256').update(text).digest('hex')}`;

/** A checkout with a Keep a Changelog 2.0.0 changelog and the assembled assets of 1.0.1. */
async function assembled(): Promise<string> {
  const root = await tempRoot('release-publication-');
  await mkdir(path.join(root, 'packages/sdk'), { recursive: true });
  await writeFile(
    path.join(root, 'packages/sdk/CONSUMER_BREAKING_CHANGES.md'),
    '# Consumer breaking changes\n',
  );
  await writeFile(
    path.join(root, 'packages/sdk/CHANGELOG.md'),
    [
      '# Changelog',
      '',
      '## 1.0.1 — 2026-01-02',
      '',
      'Publish one signed archive and refuse a moved tag.',
      '',
      '### Fixed',
      '',
      '- Publish one signed archive with [register](./CONSUMER_BREAKING_CHANGES.md).',
      '- Refuse a moved tag.',
      '',
      '## 1.0.0 — 2026-01-01',
      '',
      'Initial public library release.',
      '',
      '### Added',
      '',
      '- Older.',
      '',
    ].join('\n'),
  );
  const assets = path.join(root, 'dist/public-release/release');
  await mkdir(assets, { recursive: true });
  for (const name of ASSETS) await writeFile(path.join(assets, name), body(name));
  return root;
}

/** The forge's answer about the release of the tag. */
const release = (
  isDraft: boolean,
  assets: readonly string[] = ASSETS,
  generation = 1,
): StageAnswer => ({
  stdout: JSON.stringify([
    { tag_name: 'v0.9.9', draft: false, assets: [] },
    {
      tag_name: 'v1.0.1',
      draft: isDraft,
      assets: assets.map((name) => ({ name, digest: digest(body(name, generation)) })),
    },
  ]),
});
/* The forge answers with its releases and this tag is not among them. */
const NO_RELEASE: StageAnswer = {
  stdout: JSON.stringify([{ tag_name: 'v0.9.9', draft: false, assets: [] }]),
};

/*
 * Nodes update from the latest public GitHub Release, so a public release is a rollout. It stays
 * a draft until npm serves the same signed archive and both are checked from the outside.
 */
describe('the signed assets as a draft GitHub Release', () => {
  test('the notes are the validated changelog section, rewritten links, signed assets and compare URL', async () => {
    const root = await assembled();
    const notes = await releaseNotes({
      root,
      version: '1.0.1',
      repository: REPOSITORY,
      assetsDirectory: path.join(root, 'dist/public-release/release'),
    });
    expect(notes).not.toContain('## StitchDevKit 1.0.1');
    expect(notes).toStartWith(
      'Publish one signed archive and refuse a moved tag.\n\n### Fixed',
    );
    expect(notes).toContain(
      `[register](https://github.com/${REPOSITORY}/blob/v1.0.1/packages/sdk/CONSUMER_BREAKING_CHANGES.md)`,
    );
    expect(notes).toMatch(
      /- `stitchdevkit-1\.0\.1\.tgz` \(SHA-256 `[0-9a-f]{64}`\), the same bytes npm serves/,
    );
    expect(notes).toContain('devkit verify --signed-release');
    expect(notes).toContain(
      `**Full Changelog:** https://github.com/${REPOSITORY}/compare/v1.0.0...v1.0.1`,
    );
    expect(notes).not.toContain('Older');
    await expect(
      releaseNotes({
        root,
        version: '9.9.9',
        repository: REPOSITORY,
        assetsDirectory: root,
      }),
    ).rejects.toThrow('library-release-notes-invalid');
  });

  test('a tag without a release gets a draft with every asset, human releaseTitle and the pushed tag verified', async () => {
    const root = await assembled();
    const stage = taggedCommands((argv) =>
      startsWith(argv, 'gh', 'api') ? NO_RELEASE : undefined,
    );
    await githubReleaseStage(stageContext(root, stage.commands), {
      repository: REPOSITORY,
    });
    const created = stage.asked.find((argv) =>
      startsWith(argv, 'gh', 'release', 'create'),
    );
    expect(created?.slice(0, 10)).toEqual([
      'gh',
      'release',
      'create',
      'v1.0.1',
      '--repo',
      REPOSITORY,
      '--draft',
      '--verify-tag',
      '--title',
      'StitchDevKit v1.0.1',
    ]);
    expect(created?.slice(-ASSETS.length).map((file) => path.basename(file))).toEqual(
      ASSETS,
    );
  });

  test('a release that holds exactly these bytes is left alone, draft or public', async () => {
    const root = await assembled();
    for (const isDraft of [true, false]) {
      const stage = taggedCommands((argv) =>
        startsWith(argv, 'gh', 'api') ? release(isDraft) : undefined,
      );
      await githubReleaseStage(stageContext(root, stage.commands), {
        repository: REPOSITORY,
      });
      expect(stage.forgeAsked()).toHaveLength(1);
    }
  });

  /* An upload that stopped half way, or assets of an earlier build: a draft is not public yet. */
  test('a draft that holds anything else is replaced whole', async () => {
    const root = await assembled();
    for (const held of [release(true, ASSETS.slice(0, 4)), release(true, ASSETS, 2)]) {
      const stage = taggedCommands((argv) =>
        startsWith(argv, 'gh', 'api') ? held : undefined,
      );
      await githubReleaseStage(stageContext(root, stage.commands), {
        repository: REPOSITORY,
      });
      expect(stage.forgeAsked().map((argv) => argv.slice(0, 3).join(' '))).toEqual([
        'gh api repos/owner/suite/releases?per_page=100&page=1',
        'gh release delete',
        'gh release create',
      ]);
    }
  });

  test('a public release that differs is never rewritten, and an unreadable forge is not a missing release', async () => {
    const root = await assembled();
    const diverged = taggedCommands((argv) =>
      startsWith(argv, 'gh', 'api') ? release(false, ASSETS, 2) : undefined,
    );
    await expect(
      githubReleaseStage(stageContext(root, diverged.commands), {
        repository: REPOSITORY,
      }),
    ).rejects.toThrow('release-assets-diverged');
    expect(diverged.forgeAsked()).toHaveLength(1);
    const unreadable = taggedCommands((argv) =>
      startsWith(argv, 'gh', 'api')
        ? { exitCode: 1, stderr: 'HTTP 502: Bad Gateway' }
        : undefined,
    );
    await expect(
      githubReleaseStage(stageContext(root, unreadable.commands), {
        repository: REPOSITORY,
      }),
    ).rejects.toThrow('release-github-unreadable');
  });

  test('releases past page 1 are found by pagination (draft and public), and malformed or stalled pages refuse', async () => {
    const root = await assembled();
    const page1Items = Array.from({ length: 100 }, (_, index) => ({
      id: 1000 + index,
      tag_name: `v0.1.${index}`,
      draft: false,
      assets: [],
    }));

    /* Draft release #101 on page 2 with matching bytes is left alone. */
    const draftPage2 = taggedCommands((argv) => {
      if (argv[2] === `repos/${REPOSITORY}/releases?per_page=100&page=1`)
        return { stdout: JSON.stringify(page1Items) };
      if (argv[2] === `repos/${REPOSITORY}/releases?per_page=100&page=2`)
        return {
          stdout: JSON.stringify([
            {
              id: 2001,
              tag_name: 'v1.0.1',
              draft: true,
              assets: ASSETS.map((name) => ({ name, digest: digest(body(name, 1)) })),
            },
          ]),
        };
      return undefined;
    });
    await githubReleaseStage(stageContext(root, draftPage2.commands), {
      repository: REPOSITORY,
    });
    expect(draftPage2.forgeAsked()).toEqual([
      ['gh', 'api', `repos/${REPOSITORY}/releases?per_page=100&page=1`],
      ['gh', 'api', `repos/${REPOSITORY}/releases?per_page=100&page=2`],
    ]);

    /* Public release #101 on page 2 with diverged bytes is refused instead of creating a duplicate. */
    const publicDivergedPage2 = taggedCommands((argv) => {
      if (argv[2] === `repos/${REPOSITORY}/releases?per_page=100&page=1`)
        return { stdout: JSON.stringify(page1Items) };
      if (argv[2] === `repos/${REPOSITORY}/releases?per_page=100&page=2`)
        return {
          stdout: JSON.stringify([
            {
              id: 2002,
              tag_name: 'v1.0.1',
              draft: false,
              assets: ASSETS.map((name) => ({ name, digest: digest(body(name, 2)) })),
            },
          ]),
        };
      return undefined;
    });
    await expect(
      githubReleaseStage(stageContext(root, publicDivergedPage2.commands), {
        repository: REPOSITORY,
      }),
    ).rejects.toThrow('release-assets-diverged');

    /* Non-advancing page 2 (same IDs repeated) refuses with release-github-unreadable. */
    const stalled = taggedCommands((argv) =>
      startsWith(argv, 'gh', 'api') ? { stdout: JSON.stringify(page1Items) } : undefined,
    );
    await expect(
      githubReleaseStage(stageContext(root, stalled.commands), {
        repository: REPOSITORY,
      }),
    ).rejects.toThrow('release-github-unreadable');

    /* Malformed JSON and invalid schema refuse with release-github-unreadable. */
    const badJson = taggedCommands((argv) =>
      startsWith(argv, 'gh', 'api') ? { stdout: '{not-json' } : undefined,
    );
    await expect(
      githubReleaseStage(stageContext(root, badJson.commands), {
        repository: REPOSITORY,
      }),
    ).rejects.toThrow('release-github-unreadable');

    const badSchema = taggedCommands((argv) =>
      startsWith(argv, 'gh', 'api')
        ? { stdout: JSON.stringify({ nope: true }) }
        : undefined,
    );
    await expect(
      githubReleaseStage(stageContext(root, badSchema.commands), {
        repository: REPOSITORY,
      }),
    ).rejects.toThrow('release-github-unreadable');
  });
});

describe('the assets are built and signed once per tag', () => {
  const profile = async () => ({ signingKey: '/etc/example/release-private.pem' });
  /** A `gh release download` that leaves a generation of the assets where it was told to. */
  const downloading = (held: StageAnswer, generation: number) =>
    answeredCommands((argv) => {
      if (startsWith(argv, 'gh', 'api')) return held;
      if (startsWith(argv, 'gh', 'release', 'download')) {
        const directory = argv[7] ?? '';
        mkdirSync(directory, { recursive: true });
        for (const name of ASSETS)
          writeFileSync(path.join(directory, name), body(name, generation));
        return undefined;
      }
      if (startsWith(argv, 'cp')) {
        mkdirSync(argv[3] ?? '', { recursive: true });
        for (const name of ASSETS)
          writeFileSync(path.join(argv[3] ?? '', name), body(name, generation));
      }
      return undefined;
    });

  test('a first run builds from the release commit, signs with the machine’s key, then checks', async () => {
    const root = await assembled();
    const stage = answeredCommands((argv) =>
      startsWith(argv, 'gh', 'api') ? NO_RELEASE : undefined,
    );
    await assembleStage(stageContext(root, stage.commands), {
      repository: REPOSITORY,
      profile,
      readable: async () => {},
    });
    expect(stage.asked.slice(1).map((argv) => argv.join(' '))).toEqual([
      'git status --porcelain',
      'bun scripts/publication-guard.ts --assemble --sign /etc/example/release-private.pem',
      'bun scripts/publication-guard.ts --verify dist/public-release/release',
    ]);
  });

  /* A second build is a second signature over bytes nobody proved equal to the first. */
  test('a signed set the forge already holds for this tag is taken back, not rebuilt', async () => {
    const root = await assembled();
    const stage = downloading(release(true, ASSETS, 7), 7);
    const verified: string[] = [];
    await assembleStage(stageContext(root, stage.commands), {
      repository: REPOSITORY,
      profile,
      readable: async () => {},
      verify: async (directory) => {
        verified.push(directory);
      },
    });
    expect(verified).toHaveLength(1);
    expect(stage.asked.some((argv) => argv.includes('--assemble'))).toBe(false);
    const assets = path.join(root, 'dist/public-release/release');
    expect((await readdir(assets)).sort()).toEqual(ASSETS);
    expect(await readFile(path.join(assets, 'manifest.json'), 'utf8')).toBe(
      body('manifest.json', 7),
    );
  });

  test('a half-uploaded set does not verify, so a set is built', async () => {
    const root = await assembled();
    const stage = downloading(release(true, ASSETS.slice(0, 3)), 3);
    await assembleStage(stageContext(root, stage.commands), {
      repository: REPOSITORY,
      profile,
      readable: async () => {},
      verify: async () => {
        throw new Error('publication-guard-missing-sha256sums');
      },
    });
    expect(stage.asked.some((argv) => argv.includes('--assemble'))).toBe(true);
  });

  test('a tree that changed since the commit, or a key this account cannot read, stops it by name', async () => {
    const root = await assembled();
    const dirty = answeredCommands((argv) =>
      startsWith(argv, 'gh', 'api')
        ? NO_RELEASE
        : argv[1] === 'status'
          ? { stdout: ' M package.json' }
          : undefined,
    );
    await expect(
      assembleStage(stageContext(root, dirty.commands), {
        repository: REPOSITORY,
        profile,
        readable: async () => {},
      }),
    ).rejects.toThrow('release-tree-dirty');
    const clean = answeredCommands((argv) =>
      startsWith(argv, 'gh', 'api') ? NO_RELEASE : undefined,
    );
    await expect(
      assembleStage(stageContext(root, clean.commands), {
        repository: REPOSITORY,
        profile,
        readable: async () => {
          throw new Error('EACCES');
        },
      }),
    ).rejects.toThrow('release-signing-key-unreadable: /etc/example/release-private.pem');
    expect(clean.asked.some((argv) => argv.includes('--assemble'))).toBe(false);
  });

  test('the single-stage assemble entry refuses clean HEAD B when tag v1.0.1 points to A, before assembling or signing', async () => {
    const world = await releaseRepository(await tempRoot('release-stage-assemble-pin-'));
    await git(world.root, 'add', '--all');
    await git(world.root, 'commit', '-m', 'release A');
    const shaA = await git(world.root, 'rev-parse', 'HEAD');
    await git(world.root, 'tag', '-a', 'v1.0.1', '-m', 'StitchDevKit 1.0.1', shaA);
    await writeFile(path.join(world.root, 'packages/a/a.ts'), 'clean commit B\n');
    await git(world.root, 'add', '--all');
    await git(world.root, 'commit', '-m', 'clean commit B');
    const shaB = await git(world.root, 'rev-parse', 'HEAD');

    /* Direct stage entry (`runReleaseStage` / `scripts/release/stage.ts`): refuses before gh or --assemble. */
    const stageCommands = realCommands(world.root, (argv) =>
      startsWith(argv, 'gh', 'api') ? NO_RELEASE : undefined,
    );
    let caught: Error | null = null;
    try {
      await runReleaseStage(
        stageContext(world.root, stageCommands.commands, '1.0.1'),
        'assemble',
        undefined,
      );
    } catch (error) {
      caught = error instanceof Error ? error : new Error(String(error));
    }
    expect(caught).not.toBeNull();
    expect(caught?.message).toContain('release-candidate-moved');
    expect(caught?.message).toContain(shaA);
    expect(caught?.message).toContain(shaB);
    expect(stageCommands.asked.some((argv) => argv[0] === 'gh')).toBe(false);
    expect(stageCommands.asked.some((argv) => argv.includes('--assemble'))).toBe(false);

    /* Real CLI invocation printed by release (`bun scripts/release/stage.ts assemble 1.0.1`). */
    const stageScript = path.resolve(import.meta.dir, '../scripts/release/stage.ts');
    const cli = await runProcess(['bun', stageScript, 'assemble', '1.0.1'], world.root);
    expect(cli.exitCode).toBe(1);
    expect(cli.stderr).toContain('release-candidate-moved');
    expect(cli.stderr).toContain(shaA);
    expect(cli.stderr).toContain(shaB);

    /* Positive control: HEAD back on A passes the tag check and enters assembleStage. */
    await git(world.root, 'checkout', '--quiet', shaA);
    const okCommands = realCommands(world.root, (argv) => {
      if (startsWith(argv, 'gh', 'api')) return NO_RELEASE;
      if (startsWith(argv, 'git', 'status')) return { stdout: ' M sentinel.txt' };
      return undefined;
    });
    await expect(
      runReleaseStage(
        stageContext(world.root, okCommands.commands, '1.0.1'),
        'assemble',
        undefined,
      ),
    ).rejects.toThrow('release-tree-dirty');
    expect(okCommands.asked.some((argv) => startsWith(argv, 'git', 'status'))).toBe(true);
  });
});

const RUN_URL = 'https://github.com/owner/suite/actions/runs/77';

describe('npm publishes that same archive', () => {
  test('a version the registry already holds is not published again', async () => {
    const stage = taggedCommands();
    await npmStage(stageContext('/checkout', stage.commands), {
      repository: REPOSITORY,
      published: async () => true,
    });
    expect(stage.forgeAsked()).toEqual([]);
  });

  test('the workflow runs on the tag’s own ref, and the run watched is the one this dispatch created', async () => {
    const stage = taggedCommands((argv) =>
      startsWith(argv, 'gh', 'workflow', 'run') ? { stdout: RUN_URL } : undefined,
    );
    const watched: number[] = [];
    const ctx = stageContext('/checkout', stage.commands);
    await npmStage(ctx, {
      repository: REPOSITORY,
      published: async () => false,
      watch: async (runId) => {
        watched.push(runId);
      },
    });
    expect(stage.forgeAsked()).toEqual([
      [
        'gh',
        'workflow',
        'run',
        'npm-publish.yml',
        '--repo',
        REPOSITORY,
        '--ref',
        'v1.0.1',
        '--field',
        'tag=v1.0.1',
      ],
    ]);
    expect(watched).toEqual([77]);
    expect(ctx.said.at(-1)).toContain('run 77 published stitchdevkit@1.0.1');
  });

  test('a run that fails, or a dispatch that names no run, stops the release', async () => {
    const dispatched = taggedCommands((argv) =>
      startsWith(argv, 'gh', 'workflow', 'run') ? { stdout: RUN_URL } : undefined,
    );
    await expect(
      npmStage(stageContext('/checkout', dispatched.commands), {
        repository: REPOSITORY,
        published: async () => false,
        watch: async () => {
          throw new Error('GitHub Actions run 77 failed');
        },
      }),
    ).rejects.toThrow('GitHub Actions run 77 failed');
    const silent = taggedCommands();
    await expect(
      npmStage(stageContext('/checkout', silent.commands), {
        repository: REPOSITORY,
        published: async () => false,
        watch: async () => {},
      }),
    ).rejects.toThrow('did not return a workflow run URL');
  });

  test('the default npm watch targets the declared forge repository and names the run id on failure', async () => {
    const forgeRepo = 'declared-org/npm-forge';
    const ok = taggedCommands((argv) =>
      startsWith(argv, 'gh', 'workflow', 'run')
        ? { stdout: `https://github.com/${forgeRepo}/actions/runs/77` }
        : argv[0] === 'gh' &&
            argv[1] === 'api' &&
            argv[2] === `repos/${forgeRepo}/actions/runs/77`
          ? {
              exitCode: 0,
              stdout: JSON.stringify({
                id: 77,
                status: 'completed',
                conclusion: 'success',
              }),
            }
          : undefined,
    );
    await npmStage(stageContext('/checkout', ok.commands), {
      repository: forgeRepo,
      published: async () => false,
    });
    expect(ok.asked).toContainEqual(['gh', 'api', `repos/${forgeRepo}/actions/runs/77`]);

    const failed = taggedCommands((argv) =>
      startsWith(argv, 'gh', 'workflow', 'run')
        ? { stdout: `https://github.com/${forgeRepo}/actions/runs/77` }
        : argv[0] === 'gh' &&
            argv[1] === 'api' &&
            argv[2] === `repos/${forgeRepo}/actions/runs/77`
          ? { exitCode: 1, stderr: 'publish step failed' }
          : undefined,
    );
    await expect(
      npmStage(stageContext('/checkout', failed.commands), {
        repository: forgeRepo,
        published: async () => false,
      }),
    ).rejects.toThrow('run 77 failed');
  });

  test('when the workflow fails after npm accepted the version and the tarball returns 404 past 6 minutes before turning 200, npmStage reaches green without repeating the release', async () => {
    const dispatched = taggedCommands((argv) =>
      startsWith(argv, 'gh', 'workflow', 'run') ? { stdout: RUN_URL } : undefined,
    );
    const ctx = stageContext('/checkout', dispatched.commands);
    let publishedCount = 0;
    let clock = 0;
    const tarballUrl = 'https://registry.npmjs.org/stitchdevkit/-/stitchdevkit-1.0.1.tgz';
    const readyAtMs = 11 * 60_000;

    await npmStage(ctx, {
      repository: REPOSITORY,
      published: async () => {
        publishedCount += 1;
        return publishedCount > 1;
      },
      watch: async () => {
        throw new Error('GitHub Actions run 77 failed: visibility-timeout');
      },
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      npmVisibilityPollIntervalMs: 60_000,
      registryFetch: async (url) => {
        const href = String(url);
        if (href.endsWith('/stitchdevkit/1.0.1')) {
          return new Response(
            JSON.stringify({
              name: 'stitchdevkit',
              version: '1.0.1',
              dist: { tarball: tarballUrl },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (href === tarballUrl) {
          return new Response('', { status: clock < readyAtMs ? 404 : 200 });
        }
        return new Response('', { status: 404 });
      },
    });
    expect(clock).toBe(readyAtMs);
    expect(ctx.said.at(-1)).toContain(
      'stitchdevkit@1.0.1 was accepted by npm and its archive is now served',
    );
  });

  test('negative control: when the workflow fails after npm accepted metadata and the tarball never appears, npmStage refuses with visibility-timeout naming accepted version and elapsed time', async () => {
    const dispatched = taggedCommands((argv) =>
      startsWith(argv, 'gh', 'workflow', 'run') ? { stdout: RUN_URL } : undefined,
    );
    let publishedCount = 0;
    let clock = 0;
    const tarballUrl = 'https://registry.npmjs.org/stitchdevkit/-/stitchdevkit-1.0.1.tgz';

    let caught: unknown;
    try {
      await npmStage(stageContext('/checkout', dispatched.commands), {
        repository: REPOSITORY,
        published: async () => {
          publishedCount += 1;
          return publishedCount > 1;
        },
        watch: async () => {
          throw new Error('GitHub Actions run 77 failed: visibility-timeout');
        },
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        npmVisibilityTimeoutMs: 180_000,
        npmVisibilityPollIntervalMs: 60_000,
        registryFetch: async (url) => {
          const href = String(url);
          if (href.endsWith('/stitchdevkit/1.0.1')) {
            return new Response(
              JSON.stringify({
                name: 'stitchdevkit',
                version: '1.0.1',
                dist: { tarball: tarballUrl },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          return new Response('', { status: 404 });
        },
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught).toMatchObject({ code: 'visibility-timeout' });
    expect(String(caught)).toContain('npm accepted stitchdevkit@1.0.1');
    expect(String(caught)).toContain('180000 ms');
    expect(String(caught)).toContain('re-run the release once the archive is served');
  });
});

/** A `gh release download` that leaves the signed archive in the directory it was given. */
function downloadingArchive(sha: string) {
  return answeredCommands((argv) => {
    if (startsWith(argv, 'git', 'rev-parse')) return { stdout: sha };
    if (startsWith(argv, 'gh', 'release', 'download')) {
      const directory = argv[7] ?? '';
      mkdirSync(directory, { recursive: true });
      writeFileSync(path.join(directory, 'stitchdevkit-1.0.1.tgz'), 'signed archive\n');
    }
    return undefined;
  });
}

describe('the release checked from the outside, then made public', () => {
  test('the downloaded assets verify under the pinned key, and npm must serve that archive with the tag’s provenance', async () => {
    const sha = 'a'.repeat(40);
    const stage = downloadingArchive(sha);
    const directories: string[] = [];
    const asked: unknown[] = [];
    const ctx = stageContext('/checkout', stage.commands);
    await verifyStage(ctx, {
      repository: REPOSITORY,
      verify: async (releaseDirectory) => {
        directories.push(releaseDirectory);
      },
      verifyNpm: async (input) => {
        asked.push(input);
        return [
          {
            name: 'stitchdevkit',
            version: '1.0.1',
            integrity: 'sha512-signed',
            sha512: 'ff',
            invocationId: 'https://example.invalid/runs/77/attempts/1',
            attestationUrl: 'https://example.invalid/attestations',
            repository: REPOSITORY,
            workflowPath: '.github/workflows/npm-publish.yml',
            workflowRef: 'refs/tags/v1.0.1',
            sha,
          },
        ];
      },
    });
    const download = stage.asked.find((argv) =>
      startsWith(argv, 'gh', 'release', 'download'),
    );
    const releaseDirectory = download?.[7] ?? '';
    expect(directories).toEqual([releaseDirectory]);
    /* The archive handed to the npm check is the downloaded signed one: no other archive exists. */
    expect(asked).toEqual([
      {
        packages: [
          {
            name: 'stitchdevkit',
            version: '1.0.1',
            archivePath: path.join(releaseDirectory, 'stitchdevkit-1.0.1.tgz'),
            bytes: 15,
            sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
          },
        ],
        source: {
          repository: REPOSITORY,
          tag: 'v1.0.1',
          sha,
          workflowPath: '.github/workflows/npm-publish.yml',
        },
        waitForVisibility: true,
        visibilityTimeoutMs: NPM_VISIBILITY_TIMEOUT_MS,
      },
    ]);
    /* npm showed a version twelve minutes after its publish step; the wait is longer than that. */
    expect(NPM_VISIBILITY_TIMEOUT_MS).toBeGreaterThan(12 * 60_000);
    expect(ctx.said.at(-1)).toContain('provenance from refs/tags/v1.0.1');
  });

  test('assets that do not verify stop the release before npm is asked', async () => {
    const stage = downloadingArchive('a'.repeat(40));
    let npmAsked = false;
    await expect(
      verifyStage(stageContext('/checkout', stage.commands), {
        repository: REPOSITORY,
        verify: async () => {
          throw new Error('publication-guard-invalid-signature');
        },
        verifyNpm: async () => {
          npmAsked = true;
          return [];
        },
      }),
    ).rejects.toThrow('publication-guard-invalid-signature');
    expect(npmAsked).toBe(false);
  });

  test('the verified draft is made public once, and a release that is not there is named', async () => {
    const draft = taggedCommands((argv) =>
      startsWith(argv, 'gh', 'api') ? release(true) : undefined,
    );
    await publishReleaseStage(stageContext('/checkout', draft.commands), {
      repository: REPOSITORY,
    });
    expect(draft.asked.at(-1)).toEqual([
      'gh',
      'release',
      'edit',
      'v1.0.1',
      '--repo',
      REPOSITORY,
      '--draft=false',
      '--latest',
    ]);
    const open = taggedCommands((argv) =>
      startsWith(argv, 'gh', 'api') ? release(false) : undefined,
    );
    await publishReleaseStage(stageContext('/checkout', open.commands), {
      repository: REPOSITORY,
    });
    expect(open.forgeAsked()).toHaveLength(1);
    const absent = taggedCommands((argv) =>
      startsWith(argv, 'gh', 'api') ? NO_RELEASE : undefined,
    );
    await expect(
      publishReleaseStage(stageContext('/checkout', absent.commands), {
        repository: REPOSITORY,
      }),
    ).rejects.toThrow('release-draft-missing');
  });
});

describe('this node takes the version it published', () => {
  const HOST_DEVKIT = '/usr/local/bin/devkit';
  const hostCommands = (answers: (argv: readonly string[]) => StageAnswer | undefined) =>
    answeredCommands((argv) =>
      startsWith(argv, 'sh', '-c', HOST_DEVKIT_LOOKUP_SCRIPT)
        ? { stdout: HOST_DEVKIT }
        : answers(argv),
    );
  const status = (
    installedVersion: string | null,
    selfVerification: string,
    held: { hold?: unknown; devBuild?: unknown } = {},
  ) => ({
    stdout: JSON.stringify({ installedVersion, selfVerification, hold: null, ...held }),
  });
  const devBuild = (baseVersion: string, holdCreatedByDevDelivery = true) => ({
    hold: {
      reason:
        'dev-build 20d8cf3f1141 active; restore signed release with bun run dev:restore',
      heldAt: '2026-01-02T07:23:54Z',
      version: baseVersion,
    },
    devBuild: {
      schema: 'node-dev-delivery/v1',
      buildHash: '20d8cf3f1141'.padEnd(64, 'a'),
      baseVersion,
      installedAt: '2026-01-02T07:23:54Z',
      holdCreatedByDevDelivery,
    },
  });

  test('a machine without devkit has nothing to update', async () => {
    const stage = answeredCommands((argv) =>
      argv[0] === 'sh' ? { exitCode: 1 } : undefined,
    );
    const ctx = stageContext('/checkout', stage.commands);
    await nodeUpdateStage(ctx);
    expect(stage.asked).toHaveLength(1);
    expect(ctx.said[0]).toContain('nothing to update');
  });

  test('the node updates and must then report the released version, self-verified', async () => {
    const good = hostCommands((argv) =>
      startsWith(argv, HOST_DEVKIT, 'status') ? status('1.0.1', 'verified') : undefined,
    );
    await nodeUpdateStage(stageContext('/checkout', good.commands));
    expect(good.asked).toEqual([
      ['sh', '-c', HOST_DEVKIT_LOOKUP_SCRIPT],
      [HOST_DEVKIT, 'status', '--json'],
      [HOST_DEVKIT, 'update'],
      [HOST_DEVKIT, 'status', '--json'],
    ]);
    for (const reported of [status('1.0.0', 'verified'), status('1.0.1', 'failed')]) {
      const lagging = hostCommands((argv) =>
        startsWith(argv, HOST_DEVKIT, 'status') ? reported : undefined,
      );
      await expect(
        nodeUpdateStage(stageContext('/checkout', lagging.commands), {
          wait: async () => {},
        }),
      ).rejects.toThrow('release-node-update-unconfirmed');
    }
    const refused = hostCommands((argv) => {
      if (startsWith(argv, HOST_DEVKIT, 'update')) return { exitCode: 3 };
      return startsWith(argv, HOST_DEVKIT, 'status')
        ? status('1.0.0', 'verified')
        : undefined;
    });
    await expect(
      nodeUpdateStage(stageContext('/checkout', refused.commands), {
        wait: async () => {},
      }),
    ).rejects.toThrow('release-node-update-failed: devkit update exited 3');
  });

  test('node-update retries within its attempt bound when /releases/latest lags behind and stops immediately on non-lagging failures', async () => {
    expect(DEFAULT_NODE_UPDATE_MAX_ATTEMPTS).toBe(6);
    expect(DEFAULT_NODE_UPDATE_RETRY_DELAY_MS).toBe(5_000);

    /* Positive control: stale verified 1.0.0 on attempt 1, target 1.0.1 on attempt 2 after one wait. */
    let updates = 0;
    const waited: number[] = [];
    const recovering = hostCommands((argv) => {
      if (startsWith(argv, HOST_DEVKIT, 'update')) {
        updates += 1;
        return { exitCode: 0 };
      }
      if (!startsWith(argv, HOST_DEVKIT, 'status')) return undefined;
      return updates >= 2 ? status('1.0.1', 'verified') : status('1.0.0', 'verified');
    });
    const ctx = stageContext('/checkout', recovering.commands);
    await nodeUpdateStage(ctx, {
      delayMs: 5_000,
      wait: async (ms) => {
        waited.push(ms);
      },
    });
    expect(updates).toBe(2);
    expect(waited).toEqual([5_000]);
    expect(ctx.said.some((line) => line.includes('attempt 1/6'))).toBe(true);
    expect(ctx.said.at(-1)).toContain('this node runs 1.0.1, self-verified');

    /* dev:restore runs once before the retry loop even when devkit update retries. */
    let restoredCalls = 0;
    let updateAfterRestore = 0;
    const restoredWaits: number[] = [];
    const restoring = hostCommands((argv) => {
      if (startsWith(argv, 'bun', 'run', 'dev:restore')) {
        restoredCalls += 1;
        return { exitCode: 0 };
      }
      if (startsWith(argv, HOST_DEVKIT, 'update')) {
        updateAfterRestore += 1;
        return { exitCode: 0 };
      }
      if (!startsWith(argv, HOST_DEVKIT, 'status')) return undefined;
      if (restoredCalls === 0) return status('1.0.1-dev', 'verified', devBuild('1.0.1'));
      return updateAfterRestore >= 2
        ? status('1.0.1', 'verified')
        : status('1.0.0', 'verified');
    });
    await nodeUpdateStage(stageContext('/checkout', restoring.commands), {
      maxAttempts: 3,
      delayMs: 2_000,
      wait: async (ms) => {
        restoredWaits.push(ms);
      },
    });
    expect(restoredCalls).toBe(1);
    expect(updateAfterRestore).toBe(2);
    expect(restoredWaits).toEqual([2_000]);

    /* Exhausting all attempts waits maxAttempts - 1 times and refuses with release-node-update-unconfirmed. */
    const exhaustedWaits: number[] = [];
    const exhausted = hostCommands((argv) =>
      startsWith(argv, HOST_DEVKIT, 'status') ? status('1.0.0', 'verified') : undefined,
    );
    await expect(
      nodeUpdateStage(stageContext('/checkout', exhausted.commands), {
        maxAttempts: 4,
        delayMs: 1_000,
        wait: async (ms) => {
          exhaustedWaits.push(ms);
        },
      }),
    ).rejects.toThrow('release-node-update-unconfirmed');
    expect(
      exhausted.asked.filter((argv) => startsWith(argv, HOST_DEVKIT, 'update')),
    ).toHaveLength(4);
    expect(exhaustedWaits).toEqual([1_000, 1_000, 1_000]);

    /* Non-lagging states fail immediately on attempt 1 with zero waits. */
    const noRetryCases: Array<{
      installedVersion: string | null;
      selfVerification?: string;
    }> = [
      { installedVersion: '1.0.1', selfVerification: 'failed' },
      { installedVersion: '1.0.0', selfVerification: 'failed' },
      { installedVersion: '1.0.0', selfVerification: 'not-run' },
      { installedVersion: '1.0.0' },
      { installedVersion: '1.0.2', selfVerification: 'verified' },
      { installedVersion: '1.0.1+build.1', selfVerification: 'verified' },
      { installedVersion: null, selfVerification: 'verified' },
      { installedVersion: 'not-semver', selfVerification: 'verified' },
    ];
    for (const reported of noRetryCases) {
      let waitCalls = 0;
      const payload = {
        stdout: JSON.stringify({
          installedVersion: reported.installedVersion,
          ...(reported.selfVerification === undefined
            ? {}
            : { selfVerification: reported.selfVerification }),
          hold: null,
        }),
      };
      let sawUpdate = false;
      const single = hostCommands((argv) => {
        if (startsWith(argv, HOST_DEVKIT, 'update')) {
          sawUpdate = true;
          return { exitCode: 0 };
        }
        if (!startsWith(argv, HOST_DEVKIT, 'status')) return undefined;
        return sawUpdate ? payload : status('1.0.0', 'verified');
      });
      await expect(
        nodeUpdateStage(stageContext('/checkout', single.commands), {
          maxAttempts: 6,
          delayMs: 5_000,
          wait: async () => {
            waitCalls += 1;
          },
        }),
      ).rejects.toThrow('release-node-update-unconfirmed');
      expect(
        single.asked.filter((argv) => startsWith(argv, HOST_DEVKIT, 'update')),
      ).toHaveLength(1);
      expect(waitCalls).toBe(0);
    }

    /* Non-zero devkit update exit on a retry attempt stops immediately with release-node-update-failed. */
    let secondAttemptCalls = 0;
    const secondFails = hostCommands((argv) => {
      if (startsWith(argv, HOST_DEVKIT, 'update')) {
        secondAttemptCalls += 1;
        return { exitCode: secondAttemptCalls === 1 ? 0 : 7 };
      }
      return startsWith(argv, HOST_DEVKIT, 'status')
        ? status('1.0.0', 'verified')
        : undefined;
    });
    await expect(
      nodeUpdateStage(stageContext('/checkout', secondFails.commands), {
        maxAttempts: 4,
        delayMs: 1_000,
        wait: async () => {},
      }),
    ).rejects.toThrow('release-node-update-failed: devkit update exited 7');
    expect(secondAttemptCalls).toBe(2);

    /* Invalid retry bounds fail closed before invoking any host command or dev:restore. */
    for (const badPolicy of [
      { maxAttempts: 0 },
      { maxAttempts: -1 },
      { maxAttempts: 1.5 },
      { maxAttempts: 1e300 },
      { delayMs: -1 },
      { delayMs: Number.NaN },
      { delayMs: Number.POSITIVE_INFINITY },
    ]) {
      const untouched = hostCommands(() => undefined);
      await expect(
        nodeUpdateStage(stageContext('/checkout', untouched.commands), badPolicy),
      ).rejects.toThrow('release-node-update-invalid-retry');
      expect(untouched.asked).toHaveLength(0);
    }
  });

  test('a working-tree build of the released version is restored to the signed release first', async () => {
    let restored = false;
    const node = hostCommands((argv) => {
      if (startsWith(argv, 'bun', 'run', 'dev:restore')) restored = true;
      if (!startsWith(argv, HOST_DEVKIT, 'status')) return undefined;
      return restored
        ? status('1.0.1', 'verified')
        : status('1.0.1-dev', 'verified', devBuild('1.0.1'));
    });
    const ctx = stageContext('/checkout', node.commands);
    await nodeUpdateStage(ctx);
    expect(node.asked).toEqual([
      ['sh', '-c', HOST_DEVKIT_LOOKUP_SCRIPT],
      [HOST_DEVKIT, 'status', '--json'],
      ['bun', 'run', 'dev:restore', '--local', '--confirm'],
      [HOST_DEVKIT, 'update'],
      [HOST_DEVKIT, 'status', '--json'],
    ]);
    expect(ctx.said[0]).toStartWith(
      'node-dev-build-superseded: this node runs dev build 20d8cf3f1141 of 1.0.1',
    );
    const failing = hostCommands((argv) => {
      if (startsWith(argv, 'bun', 'run', 'dev:restore')) return { exitCode: 4 };
      return startsWith(argv, HOST_DEVKIT, 'status')
        ? status('1.0.1-dev', 'verified', devBuild('1.0.1'))
        : undefined;
    });
    await expect(
      nodeUpdateStage(stageContext('/checkout', failing.commands)),
    ).rejects.toThrow('release-node-dev-restore-failed');
    expect(failing.asked.some((argv) => startsWith(argv, HOST_DEVKIT, 'update'))).toBe(
      false,
    );
  });

  test('a build of another version or a hand-set hold stops the stage and nothing is replaced', async () => {
    const cases: [{ hold?: unknown; devBuild?: unknown }, string][] = [
      [
        devBuild('1.0.2'),
        'node-dev-build-held: this node runs dev build 20d8cf3f1141 of 1.0.2',
      ],
      [devBuild('1.0.1', false), 'node-dev-build-held:'],
      [
        {
          hold: {
            reason: 'frozen for an audit',
            heldAt: '2026-01-02T00:00:00Z',
            version: '1.0.0',
          },
        },
        'node-updates-held: updates on this node are held since 2026-01-02T00:00:00Z at 1.0.0: frozen for an audit',
      ],
    ];
    for (const [held, line] of cases) {
      const node = hostCommands((argv) =>
        startsWith(argv, HOST_DEVKIT, 'status')
          ? status('1.0.0', 'verified', held)
          : undefined,
      );
      await expect(
        nodeUpdateStage(stageContext('/checkout', node.commands)),
      ).rejects.toThrow(line);
      expect(node.asked).toEqual([
        ['sh', '-c', HOST_DEVKIT_LOOKUP_SCRIPT],
        [HOST_DEVKIT, 'status', '--json'],
      ]);
    }
    const unreadable = hostCommands((argv) =>
      startsWith(argv, HOST_DEVKIT, 'status')
        ? { exitCode: 1, stderr: 'state root unreadable' }
        : undefined,
    );
    await expect(
      nodeUpdateStage(stageContext('/checkout', unreadable.commands)),
    ).rejects.toThrow(
      'node-hold-unreadable: devkit status --json exited 1: state root unreadable',
    );
  });

  test('ignores workspace node_modules/.bin/devkit and runs the host devkit binary', async () => {
    const root = await tempRoot('node-hold-path-shadowing-');
    const checkout = path.join(root, 'checkout');
    const workspaceBin = path.join(checkout, 'node_modules/.bin');
    const hostBin = path.join(root, 'host/bin');
    const workspaceTrap = path.join(root, 'workspace-devkit-called');
    const hostVersionFile = path.join(root, 'host-version.txt');
    const hostLogFile = path.join(root, 'host-devkit.log');
    await mkdir(workspaceBin, { recursive: true });
    await mkdir(hostBin, { recursive: true });
    await writeFile(hostVersionFile, '1.0.0\n');

    const workspaceDevkit = path.join(workspaceBin, 'devkit');
    await writeFile(
      workspaceDevkit,
      [
        '#!/bin/sh',
        `printf '%s\\n' "$*" >> ${JSON.stringify(workspaceTrap)}`,
        'echo \'Invalid input: expected "host-apps-snapshot/v3"\' >&2',
        'exit 1',
        '',
      ].join('\n'),
    );
    await chmod(workspaceDevkit, 0o755);

    const hostDevkit = path.join(hostBin, 'devkit');
    await writeFile(
      hostDevkit,
      [
        '#!/bin/sh',
        `printf '%s\\n' "$*" >> ${JSON.stringify(hostLogFile)}`,
        'if [ "$1" = "update" ]; then',
        `  printf '1.0.1\\n' > ${JSON.stringify(hostVersionFile)}`,
        '  exit 0',
        'fi',
        'if [ "$1" = "status" ] && [ "$2" = "--json" ]; then',
        `  ver="$(cat ${JSON.stringify(hostVersionFile)})"`,
        '  printf \'{"installedVersion":"%s","selfVerification":"verified","hold":null,"devBuild":null}\\n\' "$ver"',
        '  exit 0',
        'fi',
        'exit 2',
        '',
      ].join('\n'),
    );
    await chmod(hostDevkit, 0o755);

    const commandsWithPath = (pathValue: string): ReleaseCommands => {
      const exec = async (argv: readonly [string, ...string[]], timeoutMs = 15_000) => {
        const outcome = await runFiniteCommand({
          argv: [...argv],
          cwd: checkout,
          environment: { declared: { PATH: pathValue, HOME: root } },
          descendants: 'terminate-after-leader',
          output: { capture: { maxBytes: 1024 * 1024 } },
          timeoutMs,
        });
        return {
          exitCode: outcome.exitCode ?? 1,
          stdout: commandText(outcome, 'stdout', { trim: true }),
          stderr: commandText(outcome, 'stderr', { trim: true }),
        };
      };
      return {
        capture: (argv, options) => exec(argv, options?.timeoutMs),
        terminal: async (argv) => (await exec(argv)).exitCode,
      };
    };

    /* Workspace node_modules/.bin sits first on PATH (as under `bun run release`). */
    const shadowedCommands = commandsWithPath(
      [workspaceBin, hostBin, '/usr/bin', '/bin'].join(path.delimiter),
    );
    const hold = await readNodeHold(shadowedCommands);
    expect(hold).toMatchObject({ hold: null, devBuild: null });
    expect(await Bun.file(workspaceTrap).exists()).toBe(false);

    const ctx = stageContext(checkout, shadowedCommands, '1.0.1');
    await nodeUpdateStage(ctx);
    expect(ctx.said.at(-1)).toContain('this node runs 1.0.1, self-verified');
    expect((await readFile(hostVersionFile, 'utf8')).trim()).toBe('1.0.1');
    expect(await Bun.file(workspaceTrap).exists()).toBe(false);
    expect((await readFile(hostLogFile, 'utf8')).trim().split('\n')).toEqual([
      'status --json',
      'status --json',
      'update',
      'status --json',
    ]);

    /* Negative control: with only workspace node_modules/.bin/devkit on PATH, no host devkit exists. */
    const workspaceOnlyCommands = commandsWithPath(
      [workspaceBin, '/usr/bin', '/bin'].join(path.delimiter),
    );
    expect(await readNodeHold(workspaceOnlyCommands)).toBeNull();
    const noHostCtx = stageContext(checkout, workspaceOnlyCommands, '1.0.1');
    await nodeUpdateStage(noHostCtx);
    expect(noHostCtx.said[0]).toContain('nothing to update');
    expect(await Bun.file(workspaceTrap).exists()).toBe(false);
  });
});

describe('the publishing workflow hands npm the signed archive', () => {
  test('the subject is the archive of the downloaded release, bound to the tag and its commit', async () => {
    const root = await assembled();
    const releaseDirectory = path.join(root, 'dist/public-release/release');
    const asked: unknown[] = [];
    await publishSignedArchive({
      releaseDirectory,
      tag: 'v1.0.1',
      environment: { GITHUB_REPOSITORY: REPOSITORY, GITHUB_SHA: 'b'.repeat(40) },
      publish: async (input) => {
        asked.push(input);
        return { published: [], reused: [], visibility: [] };
      },
    });
    expect(asked).toEqual([
      {
        packages: [
          {
            name: 'stitchdevkit',
            version: '1.0.1',
            archivePath: path.join(releaseDirectory, 'stitchdevkit-1.0.1.tgz'),
            bytes: body('stitchdevkit-1.0.1.tgz').length,
            sha256: digest(body('stitchdevkit-1.0.1.tgz')).slice('sha256:'.length),
          },
        ],
        source: {
          repository: REPOSITORY,
          tag: 'v1.0.1',
          sha: 'b'.repeat(40),
          workflowPath: '.github/workflows/npm-publish.yml',
        },
      },
    ]);
  });

  test('a tag that is not a release tag, or a run outside the workflow, publishes nothing', async () => {
    const publish = async () => {
      throw new Error('must not publish');
    };
    await expect(
      publishSignedArchive({
        releaseDirectory: '/release',
        tag: 'main',
        environment: { GITHUB_REPOSITORY: REPOSITORY, GITHUB_SHA: 'b'.repeat(40) },
        publish,
      }),
    ).rejects.toThrow('release-npm-tag-invalid');
    await expect(
      publishSignedArchive({
        releaseDirectory: '/release',
        tag: 'v1.0.1',
        environment: {},
        publish,
      }),
    ).rejects.toThrow('release-npm-context-missing');
  });
});
