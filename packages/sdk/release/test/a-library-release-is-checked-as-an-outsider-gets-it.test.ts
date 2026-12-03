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
  libraryReleaseStages,
  runLibraryStage,
} from '../src/library/index.ts';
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
    runs: { id: number; branch: string; holds: boolean }[],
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
    /* The newest run of this commit is the release branch's, which builds nothing to publish. */
    const stage = runsOfOneCommit(sha, [
      { id: 82, branch: 'main', holds: false },
      { id: 81, branch: `release/${VERSION}-${sha.slice(0, 12)}`, holds: true },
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
});
