import { beforeAll, expect, test } from 'bun:test';
import { lstat, mkdir, symlink, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  runProcess,
  spawnUnderTest,
  stopProcessGroup,
  streamText,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { callResidentNodeRead } from '../src/node/resident/node-read-client.ts';

const tempRoot = temporaryRoots({ lifetime: 'file' });

/**
 * How long a start may take before it is a hang. The compiled binary serves in half a second on a
 * free host and in five on one with sixty of them starting, so the bound is far above both.
 */
const START_TIMEOUT_MS = 60_000;

let root: string;
let executable: string;
let sockets: string[];

beforeAll(async () => {
  root = await tempRoot('resident-exit-');
  executable = path.join(root, 'node-read-service');
  sockets = ['read.sock', 'observation.sock', 'owner.sock'].map((name) =>
    path.join(root, name),
  );
  const paths = hostAppsPlatformPaths({ targetRoot: root });
  await mkdir(path.dirname(paths.profileFile), { recursive: true });
  await writeFile(
    paths.profileFile,
    JSON.stringify({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'test-node',
      environment: 'production',
      stateRoot: paths.stateRoot,
      runtimeOwnerService: {
        nodeConfigFile: path.join(root, 'wire.json'),
        callers: [
          { caller: 'test-reader', scopes: ['runtime-read'], targets: ['test-app'] },
        ],
      },
    }),
  );
  const binary = path.join(root, 'stitchdevkit-node');
  const { exitCode: exit, stderr } = await runProcess(
    [
      process.execPath,
      'build',
      '--compile',
      path.resolve(import.meta.dir, '../src/node/commands/multicall-cli.ts'),
      '--outfile',
      binary,
    ],
    process.cwd(),
    { timeoutMs: 55_000 },
  );
  if (exit !== 0) throw new Error(`multicall compilation failed: ${stderr}`);
  await symlink(binary, executable);
}, 60_000);

async function lifecycle(stop: (child: Bun.Subprocess) => Promise<void>) {
  const child = spawnUnderTest([executable], {
    env: {
      ...Bun.env,
      DEVKIT_NODE_ROOT: root,
      DEVKIT_RESIDENT_READ_SOCKET: sockets[0],
      DEVKIT_NODE_OBSERVATION_SOCKET: sockets[1],
      DEVKIT_RUNTIME_OWNER_SOCKET: sockets[2],
    },
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 2 * START_TIMEOUT_MS,
  });
  let output = '';
  const stdout = (async () => {
    for await (const chunk of child.stdout) output += new TextDecoder().decode(chunk);
  })();
  const stderr = streamText(child.stderr);
  try {
    await until(
      () => output.includes('"event":"serving"') || child.exitCode !== null,
      START_TIMEOUT_MS,
      'the resident reported serving, or ended',
    );
    expect(output).toContain('"event":"serving"');
    for (const socket of sockets) expect((await lstat(socket)).isSocket()).toBe(true);
    const response = await callResidentNodeRead(
      {
        schema: 'resident-node-read-request/v1',
        requestId: crypto.randomUUID(),
        operation: 'node-plane-read',
      },
      { socketPath: sockets[0] },
    );
    expect(response).toMatchObject({ status: 'ok', operation: 'node-plane-read' });
    for (const socket of sockets.slice(1)) {
      const reply = await fetch('http://example.invalid/', { unix: socket });
      expect(reply.status).toBe(405);
      await reply.text();
    }
    await stop(child);
    const code = await child.exited;
    await stdout;
    expect(await stderr).toBe('');
    expect(output).toContain('"event":"stopping"');
    return { code, output };
  } finally {
    await stopProcessGroup(child);
    await child.exited;
    await stdout;
  }
}

for (const index of [0, 1, 2]) {
  test(`compiled multicall preserves socket-loss exit and restores all sockets: ${index}`, async () => {
    const lost = await lifecycle(async () => {
      const socket = sockets[index];
      if (!socket) throw new Error('missing test socket');
      await unlink(socket);
    });
    expect(lost.code).toBe(1);
    expect(lost.output).toContain('resident-required-socket-lost');
    expect(lost.output).toContain('"event":"stop-failed"');
    expect(lost.output).toContain('"exitCode":1');
    expect(lost.output).not.toContain('"event":"stopped"');
    const restarted = await lifecycle(async (child) => {
      child.kill('SIGTERM');
    });
    expect(restarted.code).toBe(0);
    expect(restarted.output).toContain('SIGTERM');
    expect(restarted.output).toContain('"event":"stopped"');
    expect(restarted.output).toContain('"exitCode":0');
  }, 180_000);
}

test('compiled multicall preserves clean SIGINT exit', async () => {
  const result = await lifecycle(async (child) => {
    child.kill('SIGINT');
  });
  expect(result.code).toBe(0);
  expect(result.output).toContain('SIGINT');
  expect(result.output).toContain('"event":"stopped"');
  expect(result.output).toContain('"exitCode":0');
}, 90_000);
