import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runArtifactPublicationGate } from '../src/artifact-channel/gate.ts';
import { runArtifactGateCli } from '../src/artifact-channel/gate-cli.ts';
import {
  initGitRepo,
  makeChannel,
  sampleManifest,
} from './artifact-channel-gate-helpers.ts';

const temp = temporaryRoots();
const repositoryRoot = path.resolve(import.meta.dir, '../../../..');
const gateCliPath = path.resolve(import.meta.dir, '../src/artifact-channel/gate-cli.ts');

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
      expect(help.stdout).toContain('devkit artifact-gate');

      // The bin itself runs the same entry
      const helpRun = await runProcess(['bun', gateCliPath, '--help'], repositoryRoot);
      expect(helpRun.exitCode).toBe(0);
      expect(helpRun.stdout).toContain('devkit artifact-gate');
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
