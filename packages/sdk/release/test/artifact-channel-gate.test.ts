import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { CliBuildManifest } from 'stitchkit/cli';
import { requireProcess, runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  defineReleaseArtifactChannel,
  type ReleaseArtifactChannel,
} from '../src/artifact-channel/contract.ts';
import { runArtifactPublicationGate } from '../src/artifact-channel/gate.ts';
import { runArtifactGateCli } from '../src/artifact-channel/gate-cli.ts';
import { readPublishedArtifact } from '../src/artifact-channel/manifest.ts';
import {
  changedPathsSince,
  componentShippingPaths,
} from '../src/artifact-channel/sources.ts';
import {
  artifactChannelAction,
  artifactPublicationVerdict,
} from '../src/artifact-channel/verdict.ts';
import type { ComponentGraph } from '../src/plan/component-plan.ts';

const temp = temporaryRoots();
const repositoryRoot = path.resolve(import.meta.dir, '../../../..');
const gateCliPath = path.resolve(import.meta.dir, '../src/artifact-channel/gate-cli.ts');

const SHA_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SHA_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const SHA_C = 'cccccccccccccccccccccccccccccccccccccccc';

function sampleManifest(overrides?: Partial<CliBuildManifest>): CliBuildManifest {
  return {
    name: 'example-cli',
    version: '1.2.0',
    commit: SHA_A,
    builtAt: '2026-12-03T00:00:00.000Z',
    assets: [
      {
        platform: 'darwin',
        arch: 'arm64',
        url: 'https://api.example.com/cli/channels/stable/example-cli-darwin-arm64.gz',
        compression: 'gzip',
        size: 1024,
        sha256: '0'.repeat(64),
      },
    ],
    ...overrides,
  };
}

function makeChannel(
  overrides?: Partial<ReleaseArtifactChannel>,
): ReleaseArtifactChannel {
  return defineReleaseArtifactChannel({
    id: 'cli',
    artifactName: 'example-cli',
    label: 'CLI',
    manifestUrl: 'https://api.example.com/cli/channels/stable/manifest.json',
    readDeployedCommit: async () => SHA_A,
    versionAt: async () => '1.2.0',
    manualRecovery: 'bun run cli:publish',
    ...overrides,
  });
}

async function initGitRepo(root: string): Promise<string> {
  await requireProcess(['git', 'init', '-q', '-b', 'main'], root);
  await requireProcess(['git', 'config', 'user.email', 'ci@example.com'], root);
  await requireProcess(['git', 'config', 'user.name', 'CI'], root);
  await mkdir(path.join(root, 'packages/cli'), { recursive: true });
  await mkdir(path.join(root, 'packages/other'), { recursive: true });
  await writeFile(path.join(root, '.gitignore'), 'packages/cli/*.ignored\n');
  await writeFile(path.join(root, 'packages/cli/index.ts'), 'export const v = 1;\n');
  await writeFile(path.join(root, 'packages/other/readme.txt'), 'hello\n');
  await requireProcess(['git', 'add', '.'], root);
  await requireProcess(['git', 'commit', '-q', '-m', 'initial'], root);
  const head = await requireProcess(['git', 'rev-parse', 'HEAD'], root);
  return head.trim();
}

describe('defineReleaseArtifactChannel validation', () => {
  test('accepts valid manual and self-publishing declarations', () => {
    const manual = makeChannel();
    expect(manual.id).toBe('cli');

    const auto = makeChannel({
      publication: {
        baseUrl: 'https://api.example.com',
        distributionDir: '/var/lib/example/cli',
        command: ['bun', 'run', 'cli:publish'],
        secrets: {
          SIGNING_KEY_FILE: { file: '/etc/example/key.pem', as: 'path' },
        },
      },
    });
    expect(auto.publication?.distributionDir).toBe('/var/lib/example/cli');
  });

  test('refuses empty required strings, non-http URLs and relative secret or distribution paths', () => {
    expect(() => makeChannel({ id: '   ' })).toThrow();
    expect(() => makeChannel({ artifactName: '' })).toThrow();
    expect(() => makeChannel({ label: '' })).toThrow();
    expect(() => makeChannel({ manualRecovery: ' ' })).toThrow();
    expect(() => makeChannel({ manifestUrl: 'file:///tmp/manifest.json' })).toThrow();
    expect(() =>
      makeChannel({
        publication: {
          baseUrl: 'ftp://example.com',
          distributionDir: '/var/lib/example/cli',
          command: ['bun', 'run', 'cli:publish'],
        },
      }),
    ).toThrow();
    expect(() =>
      makeChannel({
        publication: {
          baseUrl: 'https://api.example.com',
          distributionDir: 'relative/dist',
          command: ['bun', 'run', 'cli:publish'],
        },
      }),
    ).toThrow();
    expect(() =>
      makeChannel({
        publication: {
          baseUrl: 'https://api.example.com',
          distributionDir: '/var/lib/example/cli',
          command: ['bun', 'run', 'cli:publish'],
          secrets: {
            TOKEN: { file: 'relative/secret.txt', as: 'value' },
          },
        },
      }),
    ).toThrow();
  });
});

describe('readPublishedArtifact', () => {
  test('parses valid manifest, maps 404 and matching 503 to null, and fails closed on errors', async () => {
    const valid = sampleManifest();
    const okFetch = async () =>
      new Response(JSON.stringify(valid), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });

    const parsed = await readPublishedArtifact(
      'https://api.example.com/cli/manifest.json',
      { expectedName: 'example-cli', label: 'CLI', fetch: okFetch },
    );
    expect(parsed).toEqual(valid);

    // 404 -> null
    const notFoundFetch = async () => new Response('not found', { status: 404 });
    expect(
      await readPublishedArtifact('https://api.example.com/cli/manifest.json', {
        fetch: notFoundFetch,
      }),
    ).toBeNull();

    // 503 without a declared bodyIncludes is an outage, never an empty channel
    const empty503Fetch = async () => new Response('not published yet', { status: 503 });
    await expect(
      readPublishedArtifact('https://api.example.com/cli/manifest.json', {
        fetch: empty503Fetch,
      }),
    ).rejects.toThrow('manifest unavailable: HTTP 503');

    // 503 with matching bodyIncludes -> null
    expect(
      await readPublishedArtifact('https://api.example.com/cli/manifest.json', {
        unpublished503BodyIncludes: 'not published yet',
        fetch: empty503Fetch,
      }),
    ).toBeNull();

    // 503 with non-matching bodyIncludes -> throws
    await expect(
      readPublishedArtifact('https://api.example.com/cli/manifest.json', {
        label: 'CLI',
        unpublished503BodyIncludes: 'CHANNEL_EMPTY',
        fetch: empty503Fetch,
      }),
    ).rejects.toThrow(/manifest unavailable: HTTP 503/);

    // 500 -> throws
    const serverErrorFetch = async () => new Response('internal error', { status: 500 });
    await expect(
      readPublishedArtifact('https://api.example.com/cli/manifest.json', {
        label: 'CLI',
        fetch: serverErrorFetch,
      }),
    ).rejects.toThrow(/manifest unavailable: HTTP 500/);

    // wrong expectedName -> throws naming both
    await expect(
      readPublishedArtifact('https://api.example.com/cli/manifest.json', {
        expectedName: 'other-cli',
        label: 'CLI',
        fetch: okFetch,
      }),
    ).rejects.toThrow(/other-cli.*example-cli/);

    // invalid schema -> throws
    const badSchemaFetch = async () =>
      new Response(JSON.stringify({ name: 'example-cli' }), { status: 200 });
    await expect(
      readPublishedArtifact('https://api.example.com/cli/manifest.json', {
        label: 'CLI',
        fetch: badSchemaFetch,
      }),
    ).rejects.toThrow(/invalid manifest/);

    // network error wraps with label, URL and cause
    const rootCause = new TypeError('connect ECONNREFUSED');
    const networkFailFetch = async () => {
      throw rootCause;
    };
    let caught: unknown;
    try {
      await readPublishedArtifact('https://api.example.com/cli/manifest.json', {
        label: 'CLI',
        fetch: networkFailFetch,
      });
    } catch (error) {
      caught = error;
    }
    if (!(caught instanceof Error)) {
      throw new Error('Expected readPublishedArtifact to throw an Error');
    }
    expect(caught.message).toContain('CLI');
    expect(caught.message).toContain('https://api.example.com/cli/manifest.json');
    expect(caught.cause).toBe(rootCause);
  });
});

describe('artifactPublicationVerdict pure rules', () => {
  test('empty channel passes in both on-activation and manual modes with mode-specific wording', () => {
    const autoVerdict = artifactPublicationVerdict({
      label: 'CLI',
      candidateVersion: '0.1.0',
      published: null,
      released: null,
      publishMode: 'on-activation',
      manualRecovery: 'bun run cli:publish',
    });
    expect(autoVerdict.ok).toBe(true);
    expect(autoVerdict.message).toContain('after activation');

    const manualVerdict = artifactPublicationVerdict({
      label: 'MCP',
      candidateVersion: '0.1.0',
      published: null,
      released: null,
      publishMode: 'manual',
      manualRecovery: 'bun run mcp:publish',
    });
    expect(manualVerdict.ok).toBe(true);
    expect(manualVerdict.message).toContain('bun run mcp:publish');
  });

  test('candidate older than published or incomparable refuses (red controls)', () => {
    const older = artifactPublicationVerdict({
      label: 'CLI',
      candidateVersion: '1.1.0',
      published: { version: '1.2.0', commit: SHA_A },
      released: null,
      publishMode: 'on-activation',
      manualRecovery: 'bun run cli:publish',
    });
    expect(older.ok).toBe(false);
    expect(older.message).toContain('CLI');
    expect(older.message).toContain('1.1.0');
    expect(older.message).toContain('1.2.0');
    expect(older.message).toContain(SHA_A);
    expect(older.message).toContain('version only moves forward');

    const incomparable = artifactPublicationVerdict({
      label: 'CLI',
      candidateVersion: 'not-a-version',
      published: { version: '1.2.0', commit: SHA_A },
      released: null,
      publishMode: 'on-activation',
      manualRecovery: 'bun run cli:publish',
    });
    expect(incomparable.ok).toBe(false);
    expect(incomparable.message).toContain('not-a-version');
    expect(incomparable.message).toContain('1.2.0');
  });

  test('same-commit equivalence ignores released when published.commit === released.commit', () => {
    // Even if version computation at released differed, published already came from that exact commit.
    const sameCommit = artifactPublicationVerdict({
      label: 'CLI',
      candidateVersion: '1.2.0',
      published: { version: '1.2.0', commit: SHA_A },
      released: { version: '1.3.0', commit: SHA_A },
      publishMode: 'manual',
      manualRecovery: 'bun run cli:publish',
    });
    expect(sameCommit.ok).toBe(true);

    // Negative control: different commit triggers unpublished deployed check and fails in manual mode.
    const differentCommit = artifactPublicationVerdict({
      label: 'CLI',
      candidateVersion: '1.2.0',
      published: { version: '1.2.0', commit: SHA_A },
      released: { version: '1.3.0', commit: SHA_B },
      publishMode: 'manual',
      manualRecovery: 'bun run cli:publish',
      probeId: 'cli-delivery',
    });
    expect(differentCommit.ok).toBe(false);
    expect(differentCommit.message).toContain('cli-delivery');
  });

  test('unpublished deployed release self-heals only in on-activation when candidate catches up', () => {
    // on-activation + candidate == released -> passes
    const selfHealEqual = artifactPublicationVerdict({
      label: 'CLI',
      candidateVersion: '1.3.0',
      published: { version: '1.2.0', commit: SHA_A },
      released: { version: '1.3.0', commit: SHA_B },
      publishMode: 'on-activation',
      manualRecovery: 'bun run cli:publish',
    });
    expect(selfHealEqual.ok).toBe(true);
    expect(selfHealEqual.message).toContain('1.3.0');
    expect(selfHealEqual.message).toContain('publish itself after activation');

    // on-activation + candidate > released -> passes
    const selfHealNewer = artifactPublicationVerdict({
      label: 'CLI',
      candidateVersion: '1.4.0',
      published: { version: '1.2.0', commit: SHA_A },
      released: { version: '1.3.0', commit: SHA_B },
      publishMode: 'on-activation',
      manualRecovery: 'bun run cli:publish',
    });
    expect(selfHealNewer.ok).toBe(true);

    // on-activation + candidate < released (while candidate >= published) -> refuses
    const cannotHealOlder = artifactPublicationVerdict({
      label: 'CLI',
      candidateVersion: '1.2.0',
      published: { version: '1.2.0', commit: SHA_A },
      released: { version: '1.3.0', commit: SHA_B },
      publishMode: 'on-activation',
      manualRecovery: 'bun run cli:publish',
      probeId: 'cli-probe',
    });
    expect(cannotHealOlder.ok).toBe(false);
    expect(cannotHealOlder.message).toContain('1.3.0');
    expect(cannotHealOlder.message).toContain(SHA_B);
    expect(cannotHealOlder.message).toContain('1.2.0');
    expect(cannotHealOlder.message).toContain(SHA_A);
    expect(cannotHealOlder.message).toContain('cli-probe');
    expect(cannotHealOlder.message).toContain('bun run cli:publish');

    // manual mode + candidate >= released -> still refuses because manual channel cannot self-heal
    const manualBlocked = artifactPublicationVerdict({
      label: 'local MCP',
      candidateVersion: '1.4.0',
      published: { version: '1.2.0', commit: SHA_A },
      released: { version: '1.3.0', commit: SHA_B },
      publishMode: 'manual',
      manualRecovery: 'bun run mcp:publish',
    });
    expect(manualBlocked.ok).toBe(false);
    expect(manualBlocked.message).toContain('local MCP');
    expect(manualBlocked.message).toContain('manual publication');
    expect(manualBlocked.message).toContain('bun run mcp:publish');

    // incomparable released version -> refuses
    const badReleased = artifactPublicationVerdict({
      label: 'CLI',
      candidateVersion: '1.3.0',
      published: { version: '1.2.0', commit: SHA_A },
      released: { version: 'bad-ver', commit: SHA_B },
      publishMode: 'on-activation',
      manualRecovery: 'bun run cli:publish',
    });
    expect(badReleased.ok).toBe(false);
    expect(badReleased.message).toContain('bad-ver');
  });

  test('same version passes when clean and refuses on shipping source drift (capped at 10 paths)', () => {
    const clean = artifactPublicationVerdict({
      label: 'CLI',
      candidateVersion: '1.2.0',
      published: { version: '1.2.0', commit: SHA_A },
      released: null,
      publishMode: 'manual',
      manualRecovery: 'bun run cli:publish',
      changedSincePublished: [],
      versionFile: 'packages/cli/package.json',
    });
    expect(clean.ok).toBe(true);
    expect(clean.message).toContain('1.2.0');
    expect(clean.message).toContain(SHA_A);

    const thirteenPaths = Array.from(
      { length: 13 },
      (_, index) => `src/file-${index}.ts`,
    );
    const drifted = artifactPublicationVerdict({
      label: 'CLI',
      candidateVersion: '1.2.0',
      published: { version: '1.2.0', commit: SHA_A },
      released: null,
      publishMode: 'manual',
      manualRecovery: 'bun run cli:publish',
      changedSincePublished: thirteenPaths,
      versionFile: 'packages/cli/package.json',
    });
    expect(drifted.ok).toBe(false);
    expect(drifted.message).toContain('src/file-0.ts');
    expect(drifted.message).toContain('src/file-9.ts');
    expect(drifted.message).not.toContain('src/file-10.ts');
    expect(drifted.message).toContain('+3 more');
    expect(drifted.message).toContain('packages/cli/package.json');
  });

  test('newer version passes with mode-specific message', () => {
    const autoNewer = artifactPublicationVerdict({
      label: 'CLI',
      candidateVersion: '1.3.0',
      published: { version: '1.2.0', commit: SHA_A },
      released: null,
      publishMode: 'on-activation',
      manualRecovery: 'bun run cli:publish',
    });
    expect(autoNewer.ok).toBe(true);
    expect(autoNewer.message).toContain('after activation');

    const manualNewer = artifactPublicationVerdict({
      label: 'CLI',
      candidateVersion: '1.3.0',
      published: { version: '1.2.0', commit: SHA_A },
      released: null,
      publishMode: 'manual',
      manualRecovery: 'bun run cli:publish',
    });
    expect(manualNewer.ok).toBe(true);
    expect(manualNewer.message).toContain('bun run cli:publish');
  });
});

describe('artifactChannelAction pure rules', () => {
  test('covers all six post-activation decision branches', () => {
    // 1. empty channel -> publish
    expect(
      artifactChannelAction({
        sha: SHA_B,
        deployedVersion: '1.0.0',
        published: null,
        label: 'CLI',
      }).kind,
    ).toBe('publish');

    // 2. same commit -> current
    expect(
      artifactChannelAction({
        sha: SHA_A,
        deployedVersion: '1.0.0',
        published: { version: '1.0.0', commit: SHA_A },
      }).kind,
    ).toBe('current');
    // the same commit is the same bytes, whatever version the product now computes for it
    expect(
      artifactChannelAction({
        sha: SHA_A,
        deployedVersion: '1.1.0',
        published: { version: '1.0.0', commit: SHA_A },
      }).kind,
    ).toBe('current');
    expect(
      artifactChannelAction({
        sha: SHA_A,
        deployedVersion: 'weird',
        published: { version: '1.0.0', commit: SHA_A },
      }).kind,
    ).toBe('current');

    // 3. incomparable version -> refuse
    const bad = artifactChannelAction({
      sha: SHA_B,
      deployedVersion: 'weird',
      published: { version: '1.0.0', commit: SHA_A },
    });
    expect(bad.kind).toBe('refuse');
    expect(bad.reason).toContain('weird');

    // 4. older version -> refuse
    const older = artifactChannelAction({
      sha: SHA_B,
      deployedVersion: '0.9.0',
      published: { version: '1.0.0', commit: SHA_A },
    });
    expect(older.kind).toBe('refuse');
    expect(older.reason).toContain('version only moves forward');

    // 5. same version, different commit -> current
    expect(
      artifactChannelAction({
        sha: SHA_B,
        deployedVersion: '1.0.0',
        published: { version: '1.0.0', commit: SHA_A },
      }).kind,
    ).toBe('current');

    // 6. newer version -> publish
    expect(
      artifactChannelAction({
        sha: SHA_B,
        deployedVersion: '1.1.0',
        published: { version: '1.0.0', commit: SHA_A },
      }).kind,
    ).toBe('publish');
  });
});

describe('changedPathsSince and componentShippingPaths', () => {
  test('detects staged, unstaged and untracked files, excludes gitignored and leaves .git/index intact', async () => {
    const repo = await temp('artifact-channel-git-');
    const baseSha = await initGitRepo(repo);

    // Stage a new file, edit a tracked file unstaged, add an untracked file and an ignored file
    await writeFile(path.join(repo, 'packages/cli/staged.ts'), 'export const s = 1;\n');
    await requireProcess(['git', 'add', 'packages/cli/staged.ts'], repo);
    await writeFile(path.join(repo, 'packages/cli/index.ts'), 'export const v = 2;\n');
    await writeFile(
      path.join(repo, 'packages/cli/untracked.ts'),
      'export const u = 1;\n',
    );
    await writeFile(path.join(repo, 'packages/cli/skip.ignored'), 'ignored\n');
    await writeFile(path.join(repo, 'packages/other/readme.txt'), 'changed outside\n');

    const indexPath = path.join(repo, '.git/index');
    const indexBeforeBytes = await readFile(indexPath);
    const indexBeforeMtime = (await stat(indexPath)).mtimeMs;

    const changed = await changedPathsSince(repo, baseSha, ['packages/cli']);
    expect(changed).toEqual([
      'packages/cli/index.ts',
      'packages/cli/staged.ts',
      'packages/cli/untracked.ts',
    ]);

    const indexAfterBytes = await readFile(indexPath);
    const indexAfterMtime = (await stat(indexPath)).mtimeMs;
    expect(indexAfterBytes).toEqual(indexBeforeBytes);
    expect(indexAfterMtime).toBe(indexBeforeMtime);

    // Fail closed on missing commit (shallow/unknown SHA)
    await expect(changedPathsSince(repo, SHA_C, ['packages/cli'])).rejects.toThrow();
  });

  test('componentShippingPaths resolves transitive inputs and throws on unknown component', () => {
    const graph: ComponentGraph = {
      schemaVersion: 2,
      ignoredPaths: [],
      universalGates: [],
      universalProbes: ['health'],
      databaseInputs: [],
      components: [
        {
          id: 'shared',
          inputs: ['packages/shared/**', 'package.json'],
          dependencies: [],
          gates: [],
          builds: [],
          outputs: [],
          processes: [],
          probes: [],
        },
        {
          id: 'contract',
          inputs: ['packages/contract/**'],
          dependencies: ['shared'],
          gates: [],
          builds: [],
          outputs: [],
          processes: [],
          probes: [],
        },
        {
          id: 'cli',
          inputs: ['packages/cli/**'],
          dependencies: ['contract'],
          gates: [],
          builds: [],
          outputs: [],
          processes: [],
          probes: [],
        },
      ],
    };

    expect(componentShippingPaths(graph, 'cli')).toEqual([
      'package.json',
      'packages/cli',
      'packages/contract',
      'packages/shared',
    ]);
    expect(() => componentShippingPaths(graph, 'unknown')).toThrow(/Unknown component/);
  });
});

describe('runArtifactPublicationGate and devkit-artifact-gate CLI', () => {
  test('evaluates multi-channel list (CLI + local MCP) and fails closed on errors', async () => {
    const repo = await temp('artifact-channel-gate-');
    const headSha = await initGitRepo(repo);

    const cliManifest = sampleManifest({
      name: 'example-cli',
      version: '1.2.0',
      commit: headSha,
    });
    const mcpManifest = sampleManifest({
      name: 'example-mcp',
      version: '2.0.0',
      commit: headSha,
    });

    const mockFetch = async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/cli/manifest.json')) {
        return new Response(JSON.stringify(cliManifest), { status: 200 });
      }
      if (url.endsWith('/mcp/manifest.json')) {
        return new Response(JSON.stringify(mcpManifest), { status: 200 });
      }
      return new Response('server error', { status: 500 });
    };

    const stdout: string[] = [];
    const stderr: string[] = [];
    const passResult = await runArtifactPublicationGate(
      [
        makeChannel({
          id: 'cli',
          artifactName: 'example-cli',
          label: 'CLI',
          manifestUrl: 'https://api.example.com/cli/manifest.json',
          readDeployedCommit: async () => headSha,
          versionAt: async () => '1.2.0',
        }),
        makeChannel({
          id: 'mcp',
          artifactName: 'example-mcp',
          label: 'local MCP',
          manifestUrl: 'https://api.example.com/mcp/manifest.json',
          readDeployedCommit: async () => headSha,
          versionAt: async () => '2.1.0',
        }),
      ],
      {
        repositoryRoot: repo,
        fetch: mockFetch,
        stdout: (line) => stdout.push(line),
        stderr: (line) => stderr.push(line),
      },
    );

    expect(passResult.ok).toBe(true);
    expect(passResult.channels).toHaveLength(2);
    expect(stdout).toHaveLength(2);
    expect(stderr).toEqual([]);

    // Fail-closed matrix: HTTP 500, wrong artifactName, bad SHA from readDeployedCommit, unreachable
    const failStderr: string[] = [];
    const failResult = await runArtifactPublicationGate(
      [
        makeChannel({
          id: 'http-500',
          manifestUrl: 'https://api.example.com/broken/manifest.json',
          readDeployedCommit: async () => headSha,
        }),
        makeChannel({
          id: 'wrong-name',
          artifactName: 'different-cli',
          manifestUrl: 'https://api.example.com/cli/manifest.json',
          readDeployedCommit: async () => headSha,
        }),
        makeChannel({
          id: 'bad-sha',
          manifestUrl: 'https://api.example.com/cli/manifest.json',
          readDeployedCommit: async () => 'not-a-sha',
        }),
        makeChannel({
          id: 'hung-health',
          manifestUrl: 'https://api.example.com/cli/manifest.json',
          deployedCommitTimeoutMs: 50,
          readDeployedCommit: (signal) =>
            new Promise((_, reject) => {
              signal.addEventListener('abort', () => reject(signal.reason), {
                once: true,
              });
            }),
        }),
      ],
      {
        repositoryRoot: repo,
        fetch: mockFetch,
        stdout: () => {},
        stderr: (line) => failStderr.push(line),
      },
    );

    expect(failResult.ok).toBe(false);
    expect(failResult.channels.every((entry) => !entry.ok)).toBe(true);
    expect(
      failStderr.every((line) => line.includes('cannot compare published artifact')),
    ).toBe(true);
    /* A health endpoint that never answers is cut at its deadline, and the signal reaches it. */
    expect(failStderr.find((line) => line.startsWith('hung-health:'))).toContain(
      'cannot read the deployed commit',
    );
  });

  test('devkit-artifact-gate CLI filters --channel, rejects unknown channels and exits 0/1', async () => {
    const repo = await temp('artifact-channel-cli-');
    const headSha = await initGitRepo(repo);

    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(request) {
        const pathname = new URL(request.url).pathname;
        if (pathname === '/cli/manifest.json') {
          return new Response(
            JSON.stringify(
              sampleManifest({
                name: 'example-cli',
                version: '1.2.0',
                commit: headSha,
              }),
            ),
            { status: 200 },
          );
        }
        if (pathname === '/mcp/manifest.json') {
          return new Response(
            JSON.stringify(
              sampleManifest({
                name: 'example-mcp',
                version: '2.0.0',
                commit: headSha,
              }),
            ),
            { status: 200 },
          );
        }
        return new Response('not found', { status: 404 });
      },
    });

    try {
      const modulePath = path.join(repo, 'channels.ts');
      await writeFile(
        modulePath,
        [
          `const base = ${JSON.stringify(server.url.origin)};`,
          `const head = ${JSON.stringify(headSha)};`,
          'export const releaseArtifactChannels = [',
          '  {',
          '    id: "cli",',
          '    artifactName: "example-cli",',
          '    label: "CLI",',
          '    manifestUrl: base + "/cli/manifest.json",',
          '    readDeployedCommit: async () => head,',
          '    versionAt: async () => "1.2.0",',
          '    manualRecovery: "bun run cli:publish",',
          '  },',
          '  {',
          '    id: "mcp",',
          '    artifactName: "example-mcp",',
          '    label: "local MCP",',
          '    manifestUrl: base + "/mcp/manifest.json",',
          '    readDeployedCommit: async () => head,',
          '    versionAt: async () => "1.0.0",',
          '    manualRecovery: "bun run mcp:publish",',
          '  },',
          '];',
        ].join('\n'),
      );

      const cli = async (args: string[]) => {
        const stdout: string[] = [];
        const stderr: string[] = [];
        const exitCode = await runArtifactGateCli(args, {
          stdout: (line) => stdout.push(line),
          stderr: (line) => stderr.push(line),
        });
        return { exitCode, stdout: stdout.join('\n'), stderr: stderr.join('\n') };
      };

      // Running both fails because mcp regressed 2.0.0 -> 1.0.0
      const allRun = await cli(['channels.ts', '--cwd', repo]);
      expect(allRun.exitCode).toBe(1);
      expect(allRun.stdout).toContain('cli:');
      expect(allRun.stderr).toContain('mcp:');

      // Filtering --channel cli passes (exit 0)
      const cliOnly = await cli(['channels.ts', '--channel', 'cli', '--cwd', repo]);
      expect(cliOnly.exitCode).toBe(0);
      expect(cliOnly.stdout).toContain('cli:');
      expect(cliOnly.stderr).toBe('');

      // Unknown --channel exits 1 and names what is available
      const unknownChannel = await cli([
        'channels.ts',
        '--channel',
        'missing',
        '--cwd',
        repo,
      ]);
      expect(unknownChannel.exitCode).toBe(1);
      expect(unknownChannel.stderr).toContain(
        'Unknown artifact channel(s): missing (available: cli, mcp)',
      );

      // Arguments and modules the gate cannot use are refused, never thrown
      expect((await cli([])).stderr).toContain('Missing channel module path');
      expect((await cli(['--channel'])).stderr).toContain('Missing value for --channel');
      expect((await cli(['--cwd'])).stderr).toContain('Missing value for --cwd');
      expect((await cli(['--bogus'])).stderr).toContain('Unknown option: --bogus');
      expect((await cli(['a.ts', 'b.ts'])).stderr).toContain('Unexpected argument: b.ts');
      await writeFile(path.join(repo, 'none.ts'), 'export const other = 1;\n');
      const none = await cli(['none.ts', '--cwd', repo]);
      expect(none.exitCode).toBe(1);
      expect(none.stderr).toContain('must export releaseArtifactChannels');
      await writeFile(path.join(repo, 'empty.ts'), 'export default [];\n');
      expect((await cli(['empty.ts', '--cwd', repo])).stderr).toContain(
        'exported an empty channel list',
      );
      const help = await cli(['--help']);
      expect(help.exitCode).toBe(0);
      expect(help.stdout).toContain('devkit-artifact-gate');

      // The bin itself runs the same entry
      const helpRun = await runProcess(['bun', gateCliPath, '--help'], repositoryRoot);
      expect(helpRun.exitCode).toBe(0);
      expect(helpRun.stdout).toContain('devkit-artifact-gate');
      const binRun = await runProcess(
        ['bun', gateCliPath, 'channels.ts', '--channel', 'cli', '--cwd', repo],
        repositoryRoot,
      );
      expect(binRun.exitCode).toBe(0);
      expect(binRun.stdout).toContain('cli:');
    } finally {
      server.stop(true);
    }
  });
});
