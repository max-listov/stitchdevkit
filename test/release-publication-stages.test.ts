import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { publishSignedArchive } from '../scripts/release/npm-publish.ts';
import {
  assembleStage,
  githubReleaseStage,
  NPM_VISIBILITY_TIMEOUT_MS,
  nodeUpdateStage,
  npmStage,
  publishReleaseStage,
  releaseNotes,
  verifyStage,
} from '../scripts/release/publication-stages.ts';
import {
  answeredCommands,
  type StageAnswer,
  stageContext,
  startsWith,
} from './fixtures/release-stage-world.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();
const REPOSITORY = 'owner/suite';
const ASSETS = [
  'SHA256SUMS',
  'SHA256SUMS.sig',
  'THIRD_PARTY_NOTICES.txt',
  'install.sh',
  'manifest.json',
  'stitchdevkit-1.0.1.tgz',
];
const body = (name: string, generation = 1) => `${name} generation ${generation}\n`;
const digest = (text: string) =>
  `sha256:${createHash('sha256').update(text).digest('hex')}`;

/** A checkout with a changelog and the assembled assets of 1.0.1. */
async function assembled(): Promise<string> {
  const root = await tempRoot('release-publication-');
  await mkdir(path.join(root, 'packages/sdk'), { recursive: true });
  await writeFile(
    path.join(root, 'packages/sdk/CHANGELOG.md'),
    '# Changelog\n\n## 1.0.1 (2026-01-02)\n\n- Publish one signed archive.\n- Refuse a moved tag.\n\n## 1.0.0 (2026-01-01)\n\n- Older.\n',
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
  test('the notes are the version’s changelog and the digests of what was signed', async () => {
    const root = await assembled();
    const notes = await releaseNotes({
      root,
      version: '1.0.1',
      assetsDirectory: path.join(root, 'dist/public-release/release'),
    });
    expect(notes).toStartWith('## StitchDevKit 1.0.1\n\n- Publish one signed archive.');
    expect(notes).toMatch(
      /- `stitchdevkit-1\.0\.1\.tgz` \(SHA-256 `[0-9a-f]{64}`\), the same bytes npm serves/,
    );
    expect(notes).not.toContain('Older');
    await expect(
      releaseNotes({ root, version: '9.9.9', assetsDirectory: root }),
    ).rejects.toThrow('release-notes-missing');
  });

  test('a tag without a release gets a draft with every asset and the pushed tag verified', async () => {
    const root = await assembled();
    const stage = answeredCommands((argv) =>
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
      'v1.0.1',
    ]);
    expect(created?.slice(-6).map((file) => path.basename(file))).toEqual(ASSETS);
  });

  test('a release that holds exactly these bytes is left alone, draft or public', async () => {
    const root = await assembled();
    for (const isDraft of [true, false]) {
      const stage = answeredCommands((argv) =>
        startsWith(argv, 'gh', 'api') ? release(isDraft) : undefined,
      );
      await githubReleaseStage(stageContext(root, stage.commands), {
        repository: REPOSITORY,
      });
      expect(stage.asked).toHaveLength(1);
    }
  });

  /* An upload that stopped half way, or assets of an earlier build: a draft is not public yet. */
  test('a draft that holds anything else is replaced whole', async () => {
    const root = await assembled();
    for (const held of [release(true, ASSETS.slice(0, 4)), release(true, ASSETS, 2)]) {
      const stage = answeredCommands((argv) =>
        startsWith(argv, 'gh', 'api') ? held : undefined,
      );
      await githubReleaseStage(stageContext(root, stage.commands), {
        repository: REPOSITORY,
      });
      expect(stage.asked.map((argv) => argv.slice(0, 3).join(' '))).toEqual([
        'gh api repos/owner/suite/releases?per_page=100',
        'gh release delete',
        'gh release create',
      ]);
    }
  });

  test('a public release that differs is never rewritten, and an unreadable forge is not a missing release', async () => {
    const root = await assembled();
    const diverged = answeredCommands((argv) =>
      startsWith(argv, 'gh', 'api') ? release(false, ASSETS, 2) : undefined,
    );
    await expect(
      githubReleaseStage(stageContext(root, diverged.commands), {
        repository: REPOSITORY,
      }),
    ).rejects.toThrow('release-assets-diverged');
    expect(diverged.asked).toHaveLength(1);
    const unreadable = answeredCommands((argv) =>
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
});

const RUN_URL = 'https://github.com/owner/suite/actions/runs/77';

describe('npm publishes that same archive', () => {
  test('a version the registry already holds is not published again', async () => {
    const stage = answeredCommands(() => undefined);
    await npmStage(stageContext('/checkout', stage.commands), {
      repository: REPOSITORY,
      published: async () => true,
    });
    expect(stage.asked).toEqual([]);
  });

  test('the workflow runs on the tag’s own ref, and the run watched is the one this dispatch created', async () => {
    const stage = answeredCommands((argv) =>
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
    expect(stage.asked).toEqual([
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
    const dispatched = answeredCommands((argv) =>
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
    const silent = answeredCommands(() => undefined);
    await expect(
      npmStage(stageContext('/checkout', silent.commands), {
        repository: REPOSITORY,
        published: async () => false,
        watch: async () => {},
      }),
    ).rejects.toThrow('did not return a workflow run URL');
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
    const draft = answeredCommands((argv) =>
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
    const open = answeredCommands((argv) =>
      startsWith(argv, 'gh', 'api') ? release(false) : undefined,
    );
    await publishReleaseStage(stageContext('/checkout', open.commands), {
      repository: REPOSITORY,
    });
    expect(open.asked).toHaveLength(1);
    const absent = answeredCommands((argv) =>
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
  const status = (installedVersion: string | null, selfVerification: string) => ({
    stdout: JSON.stringify({ installedVersion, selfVerification }),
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
    const good = answeredCommands((argv) =>
      startsWith(argv, 'devkit', 'status') ? status('1.0.1', 'verified') : undefined,
    );
    await nodeUpdateStage(stageContext('/checkout', good.commands));
    expect(good.asked.map((argv) => argv.join(' '))).toEqual([
      'sh -c command -v devkit',
      'devkit update',
      'devkit status --json',
    ]);
    for (const reported of [status('1.0.0', 'verified'), status('1.0.1', 'failed')]) {
      const lagging = answeredCommands((argv) =>
        startsWith(argv, 'devkit', 'status') ? reported : undefined,
      );
      await expect(
        nodeUpdateStage(stageContext('/checkout', lagging.commands)),
      ).rejects.toThrow('release-node-update-unconfirmed');
    }
    const refused = answeredCommands((argv) =>
      startsWith(argv, 'devkit', 'update') ? { exitCode: 3 } : undefined,
    );
    await expect(
      nodeUpdateStage(stageContext('/checkout', refused.commands)),
    ).rejects.toThrow('release-node-update-failed: devkit update exited 3');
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
