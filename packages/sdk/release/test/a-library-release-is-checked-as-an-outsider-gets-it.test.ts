import { describe, expect, test } from 'bun:test';
import { sign } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  answeredCommands,
  type StageAnswer,
  stageContext,
  startsWith,
} from '../../../../test/fixtures/release-stage-world.ts';
import { sha256Hex } from '../../src/canonical-json.ts';
import {
  type LibraryReleaseDeclaration,
  libraryDeclarationRefusal,
} from '../src/library/contract.ts';
import { runLibraryStage } from '../src/library/release.ts';
import { libraryReleaseStages } from '../src/library/stage-plan.ts';
import { sha512Hex, sha512Integrity } from '../src/npm/package-archive.ts';
import { verifyTrustedNpmPackages } from '../src/npm/verify.ts';
import {
  ARCHIVES,
  checkout,
  declaration,
  foreign,
  pinned,
  REPOSITORY,
  VERSION,
} from './fixtures/library-declaration.ts';
import {
  buildAttestationBundle,
  buildSlsaStatement,
  bytesResponse,
  jsonResponse,
  PRIOR_SHA,
  TEST_SHA,
} from './npm-trusted-publication-harness.ts';

/** A `gh release download` that leaves every archive, signed as `signer` signs, where it was told. */
function downloading(
  signer: { privateKeyPem: string },
  bytes: (name: string) => string = (name) => name,
) {
  return answeredCommands((argv) => {
    if (startsWith(argv, 'git', 'rev-parse')) return { stdout: 'a'.repeat(40) };
    if (startsWith(argv, 'gh', 'release', 'download')) {
      const directory = argv[7] ?? '';
      mkdirSync(directory, { recursive: true });
      const sums = ARCHIVES.map((name) => {
        writeFileSync(path.join(directory, name), bytes(name));
        return `${sha256Hex(bytes(name))}  ${name}\n`;
      }).join('');
      writeFileSync(path.join(directory, 'SHA256SUMS'), sums);
      writeFileSync(
        path.join(directory, 'SHA256SUMS.sig'),
        sign(null, Buffer.from(sums), signer.privateKeyPem),
      );
    }
    return undefined;
  });
}

describe('what an outsider gets is checked before the release is public', () => {
  test('assets signed by a foreign key stop the release before npm is asked, and the pinned key passes', async () => {
    const root = await checkout();
    const npmAsked: unknown[] = [];
    const verifyNpm: typeof verifyTrustedNpmPackages = async (input) => {
      npmAsked.push(
        input.packages.map((item) => [item.name, path.basename(item.archivePath)]),
      );
      return input.packages.map((item) => ({
        name: item.name,
        version: item.version,
        integrity: `sha512-${item.name}`,
        sha512: 'ff',
        invocationId: 'https://example.invalid/runs/1/attempts/1',
        attestationUrl: 'https://example.invalid/attestations',
        repository: REPOSITORY,
        workflowPath: '.github/workflows/publish.yml',
        workflowRef: `refs/tags/${input.source.tag}`,
        sha: 'a'.repeat(40),
      }));
    };
    const signedBy = (signer: { privateKeyPem: string }) =>
      runLibraryStage(
        declaration(),
        stageContext(root, downloading(signer).commands, VERSION),
        'verify',
        {
          verifyNpm,
        },
      );
    await expect(signedBy(foreign)).rejects.toThrow('assets-signature-foreign');
    expect(npmAsked).toEqual([]);
    await signedBy(pinned);
    expect(npmAsked).toEqual([
      [
        ['example-lib', 'example-lib-1.2.0.tgz'],
        ['@example/client', 'example-client-0.9.0.tgz'],
      ],
      [['example-tools', 'example-tools-0.4.0.tgz']],
    ]);
  });

  test('npm serving other bytes for the second package of a tag refuses the release', async () => {
    const root = await checkout();
    /* The bytes each archive holds on the node (`downloading` writes its own name into it). */
    const integrity = (bytes: string) =>
      `sha512-${Buffer.from(new Bun.CryptoHasher('sha512').update(bytes).digest()).toString('base64')}`;
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    /* The first package is served whole and right on every surface; the second with other bytes. */
    const served = {
      'example-lib': {
        version: '1.2.0',
        bytes: 'example-lib-1.2.0.tgz',
        path: 'example-lib',
      },
      '@example/client': {
        version: '0.9.0',
        bytes: 'other bytes',
        path: '@example%2Fclient',
      },
    };
    const unserved: string[] = [];
    /* Every surface answers at once, so a verification that asks again has read one as not ready. */
    const pause = async () => {
      throw new Error('npm-asked-again: a surface served at once read as not ready');
    };
    const registry = async (url: string | URL | Request) => {
      const href = String(url);
      for (const [name, item] of Object.entries(served)) {
        const tarball = `https://registry.npmjs.org/${name}/-/${item.bytes}`;
        if (href.endsWith(`/${item.path}/${item.version}`))
          return json({
            name,
            version: item.version,
            dist: { tarball, integrity: integrity(item.bytes) },
          });
        if (href === tarball) return new Response(item.bytes, { status: 200 });
        if (href.endsWith(`/${item.path}`))
          return json({
            name,
            versions: { [item.version]: { dist: { integrity: integrity(item.bytes) } } },
          });
        if (href.includes('/-/npm/v1/attestations/') && href.includes(item.version))
          return json({
            attestations: [
              {
                predicateType: 'https://slsa.dev/provenance/v1',
                bundle: {
                  dsseEnvelope: {
                    payloadType: 'application/vnd.in-toto+json',
                    payload: 'e30=',
                    signatures: [{ sig: 'c2ln' }],
                  },
                },
              },
            ],
          });
      }
      unserved.push(href);
      return new Response('not found', { status: 404 });
    };
    await expect(
      runLibraryStage(
        declaration(),
        stageContext(root, downloading(pinned).commands, VERSION),
        'verify',
        {
          verifyNpm: (input) =>
            verifyTrustedNpmPackages({
              ...input,
              dependencies: { fetch: registry, pause },
            }),
        },
      ),
    ).rejects.toThrow(
      '@example/client@0.9.0 registry integrity differs from sealed candidate archive',
    );
    /* The control: the first package alone passes every surface and reaches the install. */
    const installs: string[] = [];
    await expect(
      runLibraryStage(
        {
          ...declaration(),
          tags: [{ prefix: 'v', packages: [{ name: 'example-lib' }], latest: true }],
        },
        stageContext(root, downloading(pinned).commands, VERSION),
        'verify',
        {
          verifyNpm: (input) =>
            verifyTrustedNpmPackages({
              ...input,
              dependencies: {
                fetch: registry,
                pause,
                runCommand: async ({ argv }) => {
                  installs.push(argv.join(' '));
                  return {
                    exitCode: 1,
                    stdout: '',
                    stderr: 'install refused by the test',
                  };
                },
              },
            }),
        },
      ),
    ).rejects.toThrow('install refused by the test');
    expect(installs).toHaveLength(1);
    expect(unserved).toEqual([]);
  });

  test('a public release of one tag that holds other bytes is never rewritten', async () => {
    const root = await checkout();
    for (const tag of ['v1.2.0', 'tools-v0.4.0']) {
      await mkdir(path.join(root, 'dist', tag), { recursive: true });
      await writeFile(path.join(root, 'dist', tag, 'asset.txt'), `${tag}\n`);
    }
    const releases: StageAnswer = {
      stdout: JSON.stringify([
        {
          tag_name: 'tools-v0.4.0',
          draft: false,
          assets: [{ name: 'asset.txt', digest: `sha256:${sha256Hex('other\n')}` }],
        },
      ]),
    };
    const stage = answeredCommands((argv) => {
      if (startsWith(argv, 'git', 'rev-parse')) return { stdout: 'a'.repeat(40) };
      return startsWith(argv, 'gh', 'api') ? releases : undefined;
    });
    await expect(
      runLibraryStage(
        declaration(),
        stageContext(root, stage.commands, VERSION),
        'github-release',
      ),
    ).rejects.toThrow('release-assets-diverged: the public release tools-v0.4.0');
    const created = stage.asked.filter((argv) =>
      startsWith(argv, 'gh', 'release', 'create'),
    );
    expect(created.map((argv) => argv[3])).toEqual(['v1.2.0']);
    expect(created[0]).toContain('--draft');
  });

  /**
   * A forge whose runs of one commit are listed newest first, each from its head branch; only a run
   * that holds the artifact leaves the archives where `gh run download` was told.
   */
  const runsOfOneCommit = (
    sha: string,
    runs: { id: number; branch: string; holds: boolean; event?: string }[],
  ) =>
    answeredCommands((argv) => {
      if (startsWith(argv, 'git', 'rev-parse')) return { stdout: sha };
      if (
        startsWith(argv, 'gh', 'api') &&
        (argv[2] ?? '').includes('/actions/workflows/')
      )
        return {
          stdout: JSON.stringify({
            total_count: runs.length,
            workflow_runs: runs.map((run) => ({
              id: run.id,
              head_sha: sha,
              head_branch: run.branch,
              event: run.event ?? 'push',
              status: 'completed',
              conclusion: 'success',
            })),
          }),
        };
      if (startsWith(argv, 'gh', 'run', 'download')) {
        const directory = argv[argv.indexOf('--dir') + 1] ?? '';
        mkdirSync(directory, { recursive: true });
        if (runs.find((run) => String(run.id) === argv[3])?.holds)
          for (const name of ARCHIVES) writeFileSync(path.join(directory, name), name);
      }
      return undefined;
    });
  /** npm's answer for every package it was asked about, from the tag at `sha`. */
  const npmServesAll =
    (sha: string, asked: string[][]): typeof verifyTrustedNpmPackages =>
    async (input) => {
      asked.push(input.packages.map((item) => item.sha256));
      return input.packages.map((item) => ({
        name: item.name,
        version: item.version,
        integrity: `sha512-${item.name}`,
        sha512: 'ff',
        invocationId: 'https://example.invalid/runs/1/attempts/1',
        attestationUrl: 'https://example.invalid/attestations',
        repository: REPOSITORY,
        workflowPath: '.github/workflows/release.yml',
        workflowRef: `refs/tags/${input.source.tag}`,
        sha,
      }));
    };
  const builtByWorkflow = (workflow?: string): LibraryReleaseDeclaration => ({
    ...declaration(),
    candidate: { branchPrefix: 'release/' },
    assets: {
      builtOn: 'workflow',
      signer: { kind: 'none' },
      archives: {
        kind: 'workflow-artifact',
        name: 'packages',
        ...(workflow === undefined ? {} : { workflow }),
      },
    },
    githubRelease: { order: 'npm-first' },
    npm: { kind: 'tag-push', workflow: 'release.yml' },
  });
  const downloadedFrom = (stage: ReturnType<typeof runsOfOneCommit>) =>
    stage.asked
      .filter((argv) => startsWith(argv, 'gh', 'run', 'download'))
      .map((a) => a[3]);

  test('unsigned assets a workflow built: a foreign signer is not applicable, and npm is still held to the archive', async () => {
    const root = await checkout();
    const unsigned = builtByWorkflow('ci.yml');
    const sha = 'b'.repeat(40);
    /* The newest run of this commit is the release branch's, which builds nothing to publish; ci.yml has start:'ci' so its proof is dispatched. */
    const stage = runsOfOneCommit(sha, [
      { id: 82, branch: 'main', holds: false, event: 'push' },
      {
        id: 81,
        branch: `release/${VERSION}-${sha.slice(0, 12)}`,
        holds: true,
        event: 'workflow_dispatch',
      },
    ]);
    const said: string[] = [];
    const asked: string[][] = [];
    await runLibraryStage(
      unsigned,
      { ...stageContext(root, stage.commands, VERSION), say: (line) => said.push(line) },
      'verify',
      { verifyNpm: npmServesAll(sha, asked) },
    );
    const listed = stage.asked.filter(
      (argv) =>
        startsWith(argv, 'gh', 'api') && (argv[2] ?? '').includes('/actions/workflows/'),
    );
    expect(listed[0]?.[2]).toContain('/actions/workflows/ci.yml/runs?');
    expect(downloadedFrom(stage)).toEqual(['81', '81']);
    expect(asked.flat()).toEqual(
      [ARCHIVES.slice(0, 2), ARCHIVES.slice(2)].flat().map((name) => sha256Hex(name)),
    );
    expect(said.some((line) => line.includes('pinned key'))).toBe(false);
    expect(
      said.filter((line) => line.startsWith('✓ verify: npm serves the archive')),
    ).toHaveLength(3);
    expect(
      libraryReleaseStages(unsigned, { version: VERSION }).map((s) => s.name),
    ).not.toContain('github-release');
  });

  test('an artifact of the npm workflow is taken from the run of each tag, not the newest run of the commit', async () => {
    const root = await checkout();
    const sha = 'd'.repeat(40);
    const stage = runsOfOneCommit(sha, [
      { id: 92, branch: `release/${VERSION}-${sha.slice(0, 12)}`, holds: false },
      { id: 91, branch: 'v1.2.0', holds: true },
      { id: 93, branch: 'tools-v0.4.0', holds: true },
    ]);
    await runLibraryStage(
      builtByWorkflow(),
      stageContext(root, stage.commands, VERSION),
      'verify',
      { verifyNpm: npmServesAll(sha, []) },
    );
    expect(downloadedFrom(stage)).toEqual(['91', '93']);
  });

  test('the draft holds no latest flag; opening it makes only the declared tag the latest release', async () => {
    const root = await checkout();
    for (const tag of ['v1.2.0', 'tools-v0.4.0']) {
      await mkdir(path.join(root, 'dist', tag), { recursive: true });
      await writeFile(path.join(root, 'dist', tag, 'asset.txt'), `${tag}\n`);
    }
    const drafts = answeredCommands((argv) => {
      if (startsWith(argv, 'git', 'rev-parse')) return { stdout: 'a'.repeat(40) };
      return startsWith(argv, 'gh', 'api') ? { stdout: '[]' } : undefined;
    });
    await runLibraryStage(
      declaration(),
      stageContext(root, drafts.commands, VERSION),
      'github-release',
    );
    const created = drafts.asked.filter((argv) =>
      startsWith(argv, 'gh', 'release', 'create'),
    );
    expect(created.map((argv) => argv.slice(0, 11))).toEqual(
      ['v1.2.0', 'tools-v0.4.0'].map((tag) => [
        'gh',
        'release',
        'create',
        tag,
        '--repo',
        REPOSITORY,
        '--draft',
        '--verify-tag',
        '--title',
        tag,
        '--notes-file',
      ]),
    );
    for (const argv of created) {
      expect(argv.filter((arg) => arg.startsWith('--latest'))).toEqual([]);
      expect(argv.slice(12)).toEqual([
        path.join(root, 'dist', argv[3] ?? '', 'asset.txt'),
      ]);
    }
    const opened = answeredCommands((argv) => {
      if (startsWith(argv, 'git', 'rev-parse')) return { stdout: 'a'.repeat(40) };
      return startsWith(argv, 'gh', 'api')
        ? {
            stdout: JSON.stringify(
              ['v1.2.0', 'tools-v0.4.0'].map((tag) => ({
                tag_name: tag,
                draft: true,
                assets: [],
              })),
            ),
          }
        : undefined;
    });
    await runLibraryStage(
      declaration(),
      stageContext(root, opened.commands, VERSION),
      'publish-release',
    );
    expect(
      opened.asked.filter((argv) => startsWith(argv, 'gh', 'release', 'edit')),
    ).toEqual([
      [
        'gh',
        'release',
        'edit',
        'v1.2.0',
        '--repo',
        REPOSITORY,
        '--draft=false',
        '--latest',
      ],
      [
        'gh',
        'release',
        'edit',
        'tools-v0.4.0',
        '--repo',
        REPOSITORY,
        '--draft=false',
        '--latest=false',
      ],
    ]);
  });

  test('npmStage waits for trigger.workflow when packages are in npm but draft-first workflow release is still a draft, and exits fast once public', async () => {
    const root = await checkout();
    const sha = 'e'.repeat(40);
    const singleTagWorkflowDecl: LibraryReleaseDeclaration = {
      ...builtByWorkflow(),
      tags: [{ prefix: 'v', packages: [{ name: 'example-lib' }], latest: true }],
      githubRelease: { order: 'draft-first', openedBy: 'workflow' },
      npm: { kind: 'tag-push', workflow: 'ci.yml', watchTimeoutMs: 45_000 },
    };

    /* Case 1: npm already has the version, GitHub Release starts as draft -> wait for ci.yml, then confirm public. */
    let releaseReads = 0;
    const watchedIds: number[] = [];
    const draftThenPublic = answeredCommands((argv) => {
      if (startsWith(argv, 'git', 'rev-parse')) return { stdout: sha };
      if (startsWith(argv, 'gh', 'api') && (argv[2] ?? '').includes('/releases?')) {
        releaseReads += 1;
        return {
          stdout: JSON.stringify([
            { tag_name: 'v1.2.0', draft: releaseReads === 1, assets: [] },
          ]),
        };
      }
      if (
        startsWith(argv, 'gh', 'api') &&
        (argv[2] ?? '').includes('/actions/workflows/ci.yml/runs?')
      ) {
        return {
          stdout: JSON.stringify({
            total_count: 1,
            workflow_runs: [
              {
                id: 701,
                head_sha: sha,
                head_branch: 'v1.2.0',
                event: 'push',
                status: 'in_progress',
                conclusion: null,
              },
            ],
          }),
        };
      }
      if (startsWith(argv, 'gh', 'api', `repos/${REPOSITORY}/actions/runs/701`)) {
        return {
          stdout: JSON.stringify({
            id: 701,
            head_sha: sha,
            head_branch: 'v1.2.0',
            event: 'push',
            status: 'completed',
            conclusion: 'success',
          }),
        };
      }
      return undefined;
    });
    const saidDraft: string[] = [];
    await runLibraryStage(
      singleTagWorkflowDecl,
      {
        ...stageContext(root, draftThenPublic.commands, VERSION),
        say: (line) => saidDraft.push(line),
      },
      'npm',
      {
        published: async () => true,
        watch: async (runId) => {
          watchedIds.push(runId);
        },
      },
    );
    expect(releaseReads).toBe(2);
    expect(watchedIds).toEqual([701]);
    expect(
      draftThenPublic.asked.some((argv) => startsWith(argv, 'gh', 'workflow', 'run')),
    ).toBe(false);
    expect(
      saidDraft.some((line) => line.includes('still a draft; waiting for ci.yml')),
    ).toBe(true);

    /* Case 2: npm already has the version and GitHub Release is already public -> fast idempotent return. */
    const alreadyPublic = answeredCommands((argv) => {
      if (startsWith(argv, 'git', 'rev-parse')) return { stdout: sha };
      if (startsWith(argv, 'gh', 'api') && (argv[2] ?? '').includes('/releases?')) {
        return {
          stdout: JSON.stringify([{ tag_name: 'v1.2.0', draft: false, assets: [] }]),
        };
      }
      return undefined;
    });
    const saidPublic: string[] = [];
    await runLibraryStage(
      singleTagWorkflowDecl,
      {
        ...stageContext(root, alreadyPublic.commands, VERSION),
        say: (line) => saidPublic.push(line),
      },
      'npm',
      { published: async () => true },
    );
    expect(
      alreadyPublic.asked.some(
        (argv) =>
          startsWith(argv, 'gh', 'api') &&
          (argv[2] ?? '').includes('/actions/workflows/'),
      ),
    ).toBe(false);
    expect(saidPublic).toEqual([
      '✓ npm: example-lib@1.2.0 is already in the registry and GitHub Release v1.2.0 is public',
    ]);

    /* Case 3: workflow finishes green, yet GitHub Release stays draft or missing -> fail closed. */
    const staysDraft = answeredCommands((argv) => {
      if (startsWith(argv, 'git', 'rev-parse')) return { stdout: sha };
      if (startsWith(argv, 'gh', 'api') && (argv[2] ?? '').includes('/releases?')) {
        return {
          stdout: JSON.stringify([{ tag_name: 'v1.2.0', draft: true, assets: [] }]),
        };
      }
      if (
        startsWith(argv, 'gh', 'api') &&
        (argv[2] ?? '').includes('/actions/workflows/ci.yml/runs?')
      ) {
        return {
          stdout: JSON.stringify({
            total_count: 1,
            workflow_runs: [
              {
                id: 702,
                head_sha: sha,
                head_branch: 'v1.2.0',
                event: 'push',
                status: 'completed',
                conclusion: 'success',
              },
            ],
          }),
        };
      }
      return undefined;
    });
    await expect(
      runLibraryStage(
        singleTagWorkflowDecl,
        stageContext(root, staysDraft.commands, VERSION),
        'npm',
        { published: async () => true },
      ),
    ).rejects.toThrow('release-still-draft: ci.yml on v1.2.0 succeeded');

    const staysMissing = answeredCommands((argv) => {
      if (startsWith(argv, 'git', 'rev-parse')) return { stdout: sha };
      if (startsWith(argv, 'gh', 'api') && (argv[2] ?? '').includes('/releases?')) {
        return { stdout: '[]' };
      }
      if (
        startsWith(argv, 'gh', 'api') &&
        (argv[2] ?? '').includes('/actions/workflows/ci.yml/runs?')
      ) {
        return {
          stdout: JSON.stringify({
            total_count: 1,
            workflow_runs: [
              {
                id: 703,
                head_sha: sha,
                head_branch: 'v1.2.0',
                event: 'push',
                status: 'completed',
                conclusion: 'success',
              },
            ],
          }),
        };
      }
      return undefined;
    });
    await expect(
      runLibraryStage(
        singleTagWorkflowDecl,
        stageContext(root, staysMissing.commands, VERSION),
        'npm',
        { published: async () => true },
      ),
    ).rejects.toThrow('release-draft-missing: ci.yml on v1.2.0 succeeded');
  });

  test('npmStage covers dispatch without re-dispatch, npm-first, stage-opened control, and post-failure draft guard', async () => {
    const root = await checkout();
    const sha = 'f'.repeat(40);
    const singleTag: LibraryReleaseDeclaration['tags'] = [
      { prefix: 'v', packages: [{ name: 'example-lib' }], latest: true },
    ];

    /* Case 4: dispatch trigger + draft-first openedBy workflow -> waits for workflow_dispatch without re-dispatching. */
    let dispatchReads = 0;
    const dispatchWait = answeredCommands((argv) => {
      if (startsWith(argv, 'git', 'rev-parse')) return { stdout: sha };
      if (startsWith(argv, 'gh', 'api') && (argv[2] ?? '').includes('/releases?')) {
        dispatchReads += 1;
        return {
          stdout: JSON.stringify([
            { tag_name: 'v1.2.0', draft: dispatchReads === 1, assets: [] },
          ]),
        };
      }
      if (
        startsWith(argv, 'gh', 'api') &&
        (argv[2] ?? '').includes('/actions/workflows/publish.yml/runs?')
      ) {
        return {
          stdout: JSON.stringify({
            total_count: 1,
            workflow_runs: [
              {
                id: 801,
                head_sha: sha,
                head_branch: 'v1.2.0',
                event: 'workflow_dispatch',
                status: 'completed',
                conclusion: 'success',
              },
            ],
          }),
        };
      }
      return undefined;
    });
    await runLibraryStage(
      {
        ...builtByWorkflow(),
        tags: singleTag,
        githubRelease: { order: 'draft-first', openedBy: 'workflow' },
        npm: {
          kind: 'dispatch',
          workflow: 'publish.yml',
          inputs: () => ({ tag: 'v1.2.0' }),
        },
      },
      stageContext(root, dispatchWait.commands, VERSION),
      'npm',
      { published: async () => true },
    );
    expect(
      dispatchWait.asked.some((argv) => startsWith(argv, 'gh', 'workflow', 'run')),
    ).toBe(false);
    expect(
      dispatchWait.asked.some(
        (argv) =>
          startsWith(argv, 'gh', 'api') &&
          (argv[2] ?? '').includes('event=workflow_dispatch'),
      ),
    ).toBe(true);

    /* Case 5: order: 'npm-first' with release missing -> waits for workflow and confirms public; already public -> fast exit. */
    let npmFirstReads = 0;
    const npmFirstWait = answeredCommands((argv) => {
      if (startsWith(argv, 'git', 'rev-parse')) return { stdout: sha };
      if (startsWith(argv, 'gh', 'api') && (argv[2] ?? '').includes('/releases?')) {
        npmFirstReads += 1;
        return {
          stdout:
            npmFirstReads === 1
              ? '[]'
              : JSON.stringify([{ tag_name: 'v1.2.0', draft: false, assets: [] }]),
        };
      }
      if (
        startsWith(argv, 'gh', 'api') &&
        (argv[2] ?? '').includes('/actions/workflows/release.yml/runs?')
      ) {
        return {
          stdout: JSON.stringify({
            total_count: 1,
            workflow_runs: [
              {
                id: 802,
                head_sha: sha,
                head_branch: 'v1.2.0',
                event: 'push',
                status: 'completed',
                conclusion: 'success',
              },
            ],
          }),
        };
      }
      return undefined;
    });
    await runLibraryStage(
      {
        ...builtByWorkflow(),
        tags: singleTag,
        githubRelease: { order: 'npm-first' },
      },
      stageContext(root, npmFirstWait.commands, VERSION),
      'npm',
      { published: async () => true },
    );
    expect(npmFirstReads).toBe(2);

    /* Case 6 (negative control): draft-first + openedBy: 'stage' keeps immediate early return without calling releaseOnGithub. */
    const stageOpened = answeredCommands((argv) => {
      if (startsWith(argv, 'git', 'rev-parse')) return { stdout: sha };
      return undefined;
    });
    await runLibraryStage(
      {
        ...declaration(),
        tags: singleTag,
        githubRelease: { order: 'draft-first', openedBy: 'stage' },
      },
      stageContext(root, stageOpened.commands, VERSION),
      'npm',
      { published: async () => true },
    );
    expect(stageOpened.asked.some((argv) => startsWith(argv, 'gh', 'api'))).toBe(false);

    /* Case 7: workflow fails after npm accepted the package, but draft-first workflow release is still draft -> rethrows workflowError. */
    let acceptedCalls = 0;
    const postFailureDraft = answeredCommands((argv) => {
      if (startsWith(argv, 'git', 'rev-parse')) return { stdout: sha };
      if (startsWith(argv, 'gh', 'api') && (argv[2] ?? '').includes('/releases?')) {
        return {
          stdout: JSON.stringify([{ tag_name: 'v1.2.0', draft: true, assets: [] }]),
        };
      }
      if (
        startsWith(argv, 'gh', 'api') &&
        (argv[2] ?? '').includes('/actions/workflows/ci.yml/runs?')
      ) {
        return {
          stdout: JSON.stringify({
            total_count: 1,
            workflow_runs: [
              {
                id: 803,
                head_sha: sha,
                head_branch: 'v1.2.0',
                event: 'push',
                status: 'completed',
                conclusion: 'failure',
              },
            ],
          }),
        };
      }
      return undefined;
    });
    await expect(
      runLibraryStage(
        {
          ...builtByWorkflow(),
          tags: singleTag,
          githubRelease: { order: 'draft-first', openedBy: 'workflow' },
          npm: { kind: 'tag-push', workflow: 'ci.yml' },
        },
        stageContext(root, postFailureDraft.commands, VERSION),
        'npm',
        {
          published: async () => {
            acceptedCalls += 1;
            return acceptedCalls > 1;
          },
        },
      ),
    ).rejects.toThrow('release-ci-red: ci.yml run 803');

    /* Case 8: release-github-unreadable propagates fail-closed when npm already has the packages. */
    const unreadableRelease = answeredCommands((argv) => {
      if (startsWith(argv, 'git', 'rev-parse')) return { stdout: sha };
      if (startsWith(argv, 'gh', 'api') && (argv[2] ?? '').includes('/releases?')) {
        return { exitCode: 1, stderr: 'HTTP 502: Bad Gateway' };
      }
      return undefined;
    });
    await expect(
      runLibraryStage(
        {
          ...builtByWorkflow(),
          tags: singleTag,
          githubRelease: { order: 'draft-first', openedBy: 'workflow' },
          npm: { kind: 'tag-push', workflow: 'ci.yml' },
        },
        stageContext(root, unreadableRelease.commands, VERSION),
        'npm',
        { published: async () => true },
      ),
    ).rejects.toThrow('release-github-unreadable');

    /* Case 9: order: 'npm-first' with release already public -> fast idempotent return without polling workflows. */
    const npmFirstPublic = answeredCommands((argv) => {
      if (startsWith(argv, 'git', 'rev-parse')) return { stdout: sha };
      if (startsWith(argv, 'gh', 'api') && (argv[2] ?? '').includes('/releases?')) {
        return {
          stdout: JSON.stringify([{ tag_name: 'v1.2.0', draft: false, assets: [] }]),
        };
      }
      return undefined;
    });
    const saidNpmFirst: string[] = [];
    await runLibraryStage(
      {
        ...builtByWorkflow(),
        tags: singleTag,
        githubRelease: { order: 'npm-first' },
      },
      {
        ...stageContext(root, npmFirstPublic.commands, VERSION),
        say: (line) => saidNpmFirst.push(line),
      },
      'npm',
      { published: async () => true },
    );
    expect(
      npmFirstPublic.asked.some(
        (argv) =>
          startsWith(argv, 'gh', 'api') &&
          (argv[2] ?? '').includes('/actions/workflows/'),
      ),
    ).toBe(false);
    expect(saidNpmFirst).toEqual([
      '✓ npm: example-lib@1.2.0 is already in the registry and GitHub Release v1.2.0 is public',
    ]);

    /* Case 10 (positive control): workflow fails after npm accepted AND GitHub Release is already public -> waits for registry archive to be served. */
    let acceptedAfterFailure = 0;
    const tarballUrl = 'https://registry.npmjs.org/example-lib/-/example-lib-1.2.0.tgz';
    const postFailurePublic = answeredCommands((argv) => {
      if (startsWith(argv, 'git', 'rev-parse')) return { stdout: sha };
      if (startsWith(argv, 'gh', 'api') && (argv[2] ?? '').includes('/releases?')) {
        return {
          stdout: JSON.stringify([{ tag_name: 'v1.2.0', draft: false, assets: [] }]),
        };
      }
      if (
        startsWith(argv, 'gh', 'api') &&
        (argv[2] ?? '').includes('/actions/workflows/ci.yml/runs?')
      ) {
        return {
          stdout: JSON.stringify({
            total_count: 1,
            workflow_runs: [
              {
                id: 804,
                head_sha: sha,
                head_branch: 'v1.2.0',
                event: 'push',
                status: 'completed',
                conclusion: 'failure',
              },
            ],
          }),
        };
      }
      return undefined;
    });
    const saidRecovered: string[] = [];
    await runLibraryStage(
      {
        ...builtByWorkflow(),
        tags: singleTag,
        githubRelease: { order: 'draft-first', openedBy: 'workflow' },
        npm: { kind: 'tag-push', workflow: 'ci.yml' },
      },
      {
        ...stageContext(root, postFailurePublic.commands, VERSION),
        say: (line) => saidRecovered.push(line),
      },
      'npm',
      {
        published: async () => {
          acceptedAfterFailure += 1;
          return acceptedAfterFailure > 1;
        },
        registryFetch: async (url) => {
          const href = String(url);
          if (href.endsWith('/example-lib/1.2.0')) {
            return new Response(
              JSON.stringify({
                name: 'example-lib',
                version: '1.2.0',
                dist: { tarball: tarballUrl },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          if (href === tarballUrl) return new Response('', { status: 200 });
          return new Response('', { status: 404 });
        },
      },
    );
    expect(saidRecovered.at(-1)).toContain(
      'example-lib@1.2.0 was accepted by npm and its archive is now served',
    );
  });

  test('verifyStage supports per-package provenance source override for reused sibling packages and fails closed on mismatch or unreadable source', async () => {
    const root = await checkout();
    await writeFile(
      path.join(root, 'packages/client/package.json'),
      JSON.stringify({ name: '@example/client', version: '0.36.0' }),
    );
    const currentVersion = '0.65.0';
    const currentTag = 'v0.65.0';
    const reusedTag = 'v0.64.0';
    const runtimeArchive = 'example-lib-0.65.0.tgz';
    const clientArchive = 'example-client-0.36.0.tgz';
    const runtimeBytes = new TextEncoder().encode('runtime-0.65.0-archive');
    const clientBytes = new TextEncoder().encode('client-0.36.0-reused-archive');

    const downloadingPair = () =>
      answeredCommands((argv) => {
        if (startsWith(argv, 'git', 'rev-parse')) return { stdout: TEST_SHA };
        if (startsWith(argv, 'gh', 'release', 'download')) {
          const directory = argv[7] ?? '';
          mkdirSync(directory, { recursive: true });
          writeFileSync(path.join(directory, runtimeArchive), runtimeBytes);
          writeFileSync(path.join(directory, clientArchive), clientBytes);
          const sums =
            `${sha256Hex(runtimeBytes)}  ${runtimeArchive}\n` +
            `${sha256Hex(clientBytes)}  ${clientArchive}\n`;
          writeFileSync(path.join(directory, 'SHA256SUMS'), sums);
          writeFileSync(
            path.join(directory, 'SHA256SUMS.sig'),
            sign(null, Buffer.from(sums), pinned.privateKeyPem),
          );
        }
        return undefined;
      });

    const servedRegistry = async (url: string | URL) => {
      const href = String(url);
      const specs = [
        {
          name: 'example-lib',
          segment: 'example-lib',
          version: '0.65.0',
          archive: runtimeArchive,
          bytes: runtimeBytes,
          workflowRef: `refs/tags/${currentTag}`,
          sha: TEST_SHA,
        },
        {
          name: '@example/client',
          segment: '@example%2Fclient',
          version: '0.36.0',
          archive: clientArchive,
          bytes: clientBytes,
          workflowRef: `refs/tags/${reusedTag}`,
          sha: PRIOR_SHA,
        },
      ];
      for (const spec of specs) {
        const integrity = sha512Integrity(spec.bytes);
        const tarball = `https://registry.npmjs.org/${spec.name}/-/${spec.archive}`;
        const attestationUrl = `https://registry.npmjs.org/-/npm/v1/attestations/${spec.segment}@${spec.version}`;
        if (href.endsWith(`/${spec.segment}/${spec.version}`))
          return jsonResponse({
            name: spec.name,
            version: spec.version,
            _npmUser: {
              name: 'GitHub Actions',
              trustedPublisher: { id: 'github', oidcConfigId: 'oidc:test' },
            },
            dist: {
              tarball,
              integrity,
              attestations: {
                url: attestationUrl,
                provenance: { predicateType: 'https://slsa.dev/provenance/v1' },
              },
            },
          });
        if (href === tarball) return bytesResponse(spec.bytes);
        if (href.endsWith(`/${spec.segment}`))
          return jsonResponse({
            name: spec.name,
            versions: { [spec.version]: { dist: { integrity } } },
          });
        if (href === attestationUrl)
          return jsonResponse(
            buildAttestationBundle(
              buildSlsaStatement({
                name: spec.name,
                version: spec.version,
                sha512: sha512Hex(spec.bytes),
                repository: REPOSITORY,
                workflowPath: '.github/workflows/publish.yml',
                workflowRef: spec.workflowRef,
                sha: spec.sha,
              }),
            ),
          );
      }
      return new Response('not found', { status: 404 });
    };

    const realVerifyNpm: typeof verifyTrustedNpmPackages = (input) =>
      verifyTrustedNpmPackages({
        ...input,
        dependencies: {
          fetch: servedRegistry,
          pause: async () => {
            throw new Error('unexpected visibility wait');
          },
          runCommand: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
        },
      });

    const singleSharedTag = (
      clientSource: LibraryReleaseDeclaration['tags'][number]['packages'][number]['source'],
    ): LibraryReleaseDeclaration => ({
      ...declaration(),
      tags: [
        {
          prefix: 'v',
          packages: [
            { name: 'example-lib' },
            {
              name: '@example/client',
              manifest: 'packages/client/package.json',
              ...(clientSource === undefined ? {} : { source: clientSource }),
            },
          ],
          latest: true,
        },
      ],
    });

    // Positive control: runtime 0.65.0 verifies against v0.65.0 while reused @example/client@0.36.0
    // verifies full SLSA v1 provenance against v0.64.0 via its per-package source resolver.
    const seenInputs: Array<{
      repository: string;
      tag: string;
      sha: string;
      workflow: string;
      name: string;
      version: string;
      archive: string;
      sha256: string;
    }> = [];
    const saidPositive: string[] = [];
    await runLibraryStage(
      singleSharedTag(async (input) => {
        seenInputs.push({
          repository: input.repository,
          tag: input.tag,
          sha: input.sha,
          workflow: input.workflow,
          name: input.package.name,
          version: input.package.version,
          archive: input.package.archive,
          sha256: input.sha256,
        });
        return { tag: reusedTag, sha: PRIOR_SHA };
      }),
      {
        ...stageContext(root, downloadingPair().commands, currentVersion),
        say: (line) => saidPositive.push(line),
      },
      'verify',
      { verifyNpm: realVerifyNpm },
    );
    expect(seenInputs).toEqual([
      {
        repository: REPOSITORY,
        tag: currentTag,
        sha: TEST_SHA,
        workflow: 'publish.yml',
        name: '@example/client',
        version: '0.36.0',
        archive: clientArchive,
        sha256: sha256Hex(clientBytes),
      },
    ]);
    expect(
      saidPositive.some((line) =>
        line.includes(
          `provenance from refs/tags/${currentTag} at ${TEST_SHA.slice(0, 12)}`,
        ),
      ),
    ).toBe(true);
    expect(
      saidPositive.some((line) =>
        line.includes(
          `provenance from refs/tags/${reusedTag} at ${PRIOR_SHA.slice(0, 12)}`,
        ),
      ),
    ).toBe(true);

    // Negative control 1: returning null/undefined (no override) or wrong tag/SHA fails closed
    // with provenance-mismatch against the real SLSA verifier.
    await expect(
      runLibraryStage(
        singleSharedTag(async () => null),
        stageContext(root, downloadingPair().commands, currentVersion),
        'verify',
        { verifyNpm: realVerifyNpm },
      ),
    ).rejects.toThrow('SLSA provenance');
    await expect(
      runLibraryStage(
        singleSharedTag({ tag: 'v0.63.0', sha: PRIOR_SHA }),
        stageContext(root, downloadingPair().commands, currentVersion),
        'verify',
        { verifyNpm: realVerifyNpm },
      ),
    ).rejects.toThrow('SLSA provenance');
    await expect(
      runLibraryStage(
        singleSharedTag({ tag: reusedTag, sha: '9'.repeat(40) }),
        stageContext(root, downloadingPair().commands, currentVersion),
        'verify',
        { verifyNpm: realVerifyNpm },
      ),
    ).rejects.toThrow('SLSA provenance');

    // Negative control 2: an unreadable source resolver fails closed before npm is contacted.
    let npmCalled = false;
    const guardNpm: typeof verifyTrustedNpmPackages = async () => {
      npmCalled = true;
      return [];
    };
    await expect(
      runLibraryStage(
        singleSharedTag(async () => {
          throw new Error('release-github-unreadable: HTTP 502 while scanning releases');
        }),
        stageContext(root, downloadingPair().commands, currentVersion),
        'verify',
        { verifyNpm: guardNpm },
      ),
    ).rejects.toThrow('release-github-unreadable');
    expect(npmCalled).toBe(false);

    // Negative control 3: half-overrides (tag without sha, sha without tag/workflowRef) refuse
    // fail-closed both dynamically in verifyStage and statically in libraryDeclarationRefusal.
    await expect(
      runLibraryStage(
        singleSharedTag(async () => ({ tag: reusedTag })),
        stageContext(root, downloadingPair().commands, currentVersion),
        'verify',
        { verifyNpm: guardNpm },
      ),
    ).rejects.toThrow('release-npm-source-invalid');
    await expect(
      runLibraryStage(
        singleSharedTag(async () => ({ sha: PRIOR_SHA })),
        stageContext(root, downloadingPair().commands, currentVersion),
        'verify',
        { verifyNpm: guardNpm },
      ),
    ).rejects.toThrow('release-npm-source-invalid');
    expect(npmCalled).toBe(false);

    expect(libraryDeclarationRefusal(singleSharedTag({ tag: reusedTag }))).toContain(
      'library-package-source-invalid',
    );
    expect(libraryDeclarationRefusal(singleSharedTag({ sha: PRIOR_SHA }))).toContain(
      'library-package-source-invalid',
    );
    expect(
      libraryDeclarationRefusal(singleSharedTag({ tag: '../bad', sha: PRIOR_SHA })),
    ).toContain('library-package-source-invalid');
    expect(
      libraryDeclarationRefusal(singleSharedTag({ tag: reusedTag, sha: PRIOR_SHA })),
    ).toBeNull();
  });
});
