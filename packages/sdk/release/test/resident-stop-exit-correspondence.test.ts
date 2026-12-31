import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { createConnection } from 'node:net';
import path from 'node:path';
import {
  runProcess,
  spawnUnderTest,
  stopProcessGroup,
  streamText,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import {
  NODE_OBSERVATION_INGRESS_PATH,
  NODE_OBSERVATION_REVISION,
  NODE_OBSERVATION_SERVICE,
} from '../src/node/observation/policy.ts';

const tempRoot = temporaryRoots();

const RUN_SOURCE = path.resolve(import.meta.dir, '../src/node/resident/node-read-run.ts');
const ANSWER_SOURCE = path.resolve(import.meta.dir, '../src/node/commands/answer.ts');
const WORKTREE_SERVICE_SOURCE = path.resolve(
  import.meta.dir,
  '../src/node/worktree/observation-service.ts',
);
const WORKTREE_READ_SOURCE = path.resolve(
  import.meta.dir,
  '../src/node/worktree/read.ts',
);

interface ResidentProcess {
  child: Bun.Subprocess<'ignore', 'pipe', 'pipe'>;
  socketPath: string;
  httpSocketPath: string;
  stdout: () => string;
  finish: () => Promise<{
    code: number;
    lines: Record<string, unknown>[];
    stderr: string;
  }>;
}

async function spawnResidentFixture(
  root: string,
  options: {
    mode: 'normal' | 'close-error' | 'fatal-error' | 'unhandled-rejection' | 'worktree';
    worktreeRoot?: string;
    delayMs?: number;
    largePayloadBytes?: number;
    watchdogMs?: number;
  },
): Promise<ResidentProcess> {
  const socketPath = path.join(root, 'resident.sock');
  const httpSocketPath = path.join(root, 'observation.sock');
  const entry = path.join(root, 'resident-fixture.ts');
  const delayMs = options.delayMs ?? 0;
  const largePayloadBytes = options.largePayloadBytes ?? 0;
  const watchdogMs = options.watchdogMs ?? 2_000;
  const script = [
    `import { runNodeCommandMain } from ${JSON.stringify(ANSWER_SOURCE)};`,
    `import { runResidentNodeReadService } from ${JSON.stringify(RUN_SOURCE)};`,
    `import { createWorktreeObservationService } from ${JSON.stringify(WORKTREE_SERVICE_SOURCE)};`,
    `import { createWorktreeGit } from ${JSON.stringify(WORKTREE_READ_SOURCE)};`,
    'const unused = async () => { throw new Error("unused fixture handler"); };',
    'const planeResult = {',
    '  schema: "node-plane-read/v1",',
    '  installed: "absent",',
    '  surface: null,',
    '  version: "0.321.0",',
    '  engineFreshness: null,',
    '  nodePlane: null,',
    '  exports: {',
    '    schema: "node-export-inventory/v1",',
    '    entries: [{ command: "apps", effect: "read", path: "/usr/local/bin/apps", status: "missing", target: null }],',
    '    readCommands: ["apps"],',
    '    mutatingCommands: [],',
    '  },',
    '};',
    `const largePadding = ${JSON.stringify(largePayloadBytes > 0 ? 'x'.repeat(largePayloadBytes) : '')};`,
    `const worktreeRoot = ${JSON.stringify(options.worktreeRoot ?? '')};`,
    `const mode = ${JSON.stringify(options.mode)};`,
    `const delayMs = ${delayMs};`,
    'const worktree = mode === "worktree"',
    '  ? createWorktreeObservationService({',
    '      declaredRoots: async () => [worktreeRoot],',
    '      git: (target, signal) => createWorktreeGit(target, signal),',
    '      settleMs: 10,',
    '      lifetimeMs: 60_000,',
    '      watchLingerMs: 60_000,',
    '    })',
    '  : mode === "close-error"',
    '    ? {',
    '        observe: async () => { throw new Error("unused"); },',
    '        open: () => ({}),',
    '        watched: () => 0,',
    '        close: async () => { throw new Error("artificial-shutdown-close-failure"); },',
    '      }',
    '    : undefined;',
    'await runNodeCommandMain("node-read-service", () =>',
    '  runResidentNodeReadService(',
    '    {',
    `      socketPath: ${JSON.stringify(socketPath)},`,
    `      httpSocketPath: ${JSON.stringify(httpSocketPath)},`,
    '      ...(worktree ? { worktree } : {}),',
    '      handlers: {',
    '        snapshot: unused,',
    '        failures: unused,',
    '        targets: unused,',
    '        observations: async () => {',
    '          if (mode === "fatal-error") {',
    '            setTimeout(() => { throw new Error("artificial-fatal-crash"); }, 10);',
    '          }',
    '          if (mode === "unhandled-rejection") {',
    '            setTimeout(() => { void Promise.reject(new Error("artificial-unhandled-rejection")); }, 10);',
    '          }',
    '          if (delayMs > 0) await Bun.sleep(delayMs);',
    '          return {',
    '            schema: "node-release-observation-page/v1",',
    '            status: "ok",',
    '            nextCursor: null,',
    '            records: [],',
    '          };',
    '        },',
    '        plane: async () => {',
    '          if (delayMs > 0) await Bun.sleep(delayMs);',
    '          return {',
    '            ...planeResult,',
    '            ...(largePadding ? { version: largePadding } : {}),',
    '          };',
    '        },',
    '        ports: unused,',
    '        routes: unused,',
    '        databases: unused,',
    '        receipt: unused,',
    '        log: unused,',
    '      },',
    '    },',
    `    { watchdogMs: ${watchdogMs} },`,
    '  ),',
    ');',
    '',
  ].join('\n');
  await writeFile(entry, script);
  const child = spawnUnderTest([process.execPath, 'run', entry], {
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 15_000,
  });
  let out = '';
  const stdoutDone = (async () => {
    for await (const chunk of child.stdout) out += new TextDecoder().decode(chunk);
  })();
  const stderrPromise = streamText(child.stderr);
  await until(
    () => out.includes('"event":"serving"') || child.exitCode !== null,
    5_000,
    'resident fixture reported serving',
  );
  if (!out.includes('"event":"serving"')) {
    throw new Error(
      `resident fixture exited before serving (code=${child.exitCode}): ${await stderrPromise}`,
    );
  }
  return {
    child,
    socketPath,
    httpSocketPath,
    stdout: () => out,
    finish: async () => {
      const code = await child.exited;
      await stdoutDone;
      const stderr = await stderrPromise;
      const lines = out
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line): Record<string, unknown> => JSON.parse(line));
      return { code, lines, stderr };
    },
  };
}

function sendRawLocalRequest(
  socketPath: string,
  operation: 'node-plane-read' | 'node-release-observation-read',
  options: { dropAfterWrite?: boolean; waitResponse?: boolean } = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    let data = '';
    socket.on('error', () => {
      resolve(data);
    });
    socket.on('data', (chunk) => {
      data += chunk.toString('utf8');
    });
    socket.on('close', () => resolve(data));
    socket.once('connect', () => {
      const payload =
        operation === 'node-plane-read'
          ? {
              schema: 'resident-node-read-request/v1',
              requestId: crypto.randomUUID(),
              operation,
            }
          : {
              schema: 'resident-node-read-request/v1',
              requestId: crypto.randomUUID(),
              operation,
              after: null,
              limit: 10,
            };
      socket.write(`${JSON.stringify(payload)}\n`, () => {
        if (options.dropAfterWrite) {
          socket.destroy();
          resolve('');
        } else if (!options.waitResponse) {
          resolve('');
        }
      });
    });
    if (options.waitResponse) {
      socket.setTimeout(5_000, () => {
        socket.destroy();
        reject(new Error('local request timed out'));
      });
    }
  });
}

async function initTempGitRepo(root: string): Promise<string> {
  const repo = path.join(root, 'repo');
  await writeFile(path.join(root, 'placeholder'), '');
  const git = async (args: string[], cwd = root) => {
    const res = await runProcess(['git', ...args], cwd, { timeoutMs: 5_000 });
    if (res.exitCode !== 0) {
      throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
    }
  };
  await git(['init', '-q', repo]);
  await writeFile(path.join(repo, 'README.md'), 'hello\n');
  await git(['add', 'README.md'], repo);
  await git(
    [
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '-q',
      '-m',
      'init',
    ],
    repo,
  );
  return repo;
}

function openWorktreeSse(httpSocketPath: string, repo: string) {
  let receivedFirstFrame = false;
  let resolveFirst: () => void = () => {};
  const firstFrame = new Promise<void>((resolve) => {
    resolveFirst = resolve;
  });
  const req = httpRequest({
    socketPath: httpSocketPath,
    path: NODE_OBSERVATION_INGRESS_PATH,
    method: 'POST',
    headers: { 'content-type': 'application/json' },
  });
  req.on('error', () => {});
  req.on('response', (res) => {
    res.on('error', () => {});
    res.on('data', (chunk: Buffer) => {
      if (!receivedFirstFrame && chunk.toString('utf8').includes('data:')) {
        receivedFirstFrame = true;
        resolveFirst();
      }
    });
  });
  req.end(
    JSON.stringify({
      v: 1,
      id: crypto.randomUUID(),
      caller: 'fixture-reader',
      service: NODE_OBSERVATION_SERVICE,
      revision: NODE_OBSERVATION_REVISION,
      operation: 'worktree-observe',
      payload: JSON.stringify({
        requestId: crypto.randomUUID(),
        root: repo,
        witnesses: [],
      }),
    }),
  );
  return {
    firstFrame,
    close: () => req.destroy(),
  };
}

/**
 * The order of the stop. How late the event loop was is a line of its own (`resident-stop-overrun.test.ts`):
 * on a loaded machine it stands between these, and says nothing about them.
 */
const stopEvents = (lines: readonly { event?: unknown }[]) =>
  lines.map((line) => line.event).filter((event) => event !== 'loop-stalled');

describe('resident stop journal matches actual exit code', () => {
  test('peer EPIPE on local socket before SIGTERM does not taint clean exit', async () => {
    const root = await tempRoot('resident-epipe-');
    const resident = await spawnResidentFixture(root, {
      mode: 'normal',
      largePayloadBytes: 1_536 * 1024,
    });
    try {
      // Trigger repeated immediate peer disconnects while writing large responses.
      for (let i = 0; i < 6; i += 1) {
        await sendRawLocalRequest(resident.socketPath, 'node-plane-read', {
          dropAfterWrite: true,
        });
      }
      // Verify the resident still answers a healthy read after peer disconnects.
      const reply = await sendRawLocalRequest(resident.socketPath, 'node-plane-read', {
        waitResponse: true,
      });
      expect(reply).toContain('"status":"ok"');

      resident.child.kill('SIGTERM');
      const result = await resident.finish();
      expect(result.code).toBe(0);
      expect(result.stderr).toBe('');
      expect(stopEvents(result.lines)).toEqual(['serving', 'stopping', 'stopped']);
      expect(result.lines.at(-1)).toMatchObject({ event: 'stopped', exitCode: 0 });
    } finally {
      await stopProcessGroup(resident.child);
    }
  }, 15_000);

  test('active reads, client drops past 250ms grace, and repeat SIGTERM exit cleanly', async () => {
    const root = await tempRoot('resident-active-drop-');
    const resident = await spawnResidentFixture(root, {
      mode: 'normal',
      delayMs: 350,
      largePayloadBytes: 64 * 1024,
      watchdogMs: 4_000,
    });
    try {
      // One local read stays connected past the 250ms forced socket destroy; one drops mid-read.
      const heldRead = sendRawLocalRequest(resident.socketPath, 'node-plane-read', {
        waitResponse: false,
      });
      const droppedRead = sendRawLocalRequest(resident.socketPath, 'node-plane-read', {
        dropAfterWrite: true,
      });
      // One HTTP unary request disconnects abruptly during SIGTERM.
      const httpDrop = httpRequest({
        socketPath: resident.httpSocketPath,
        path: NODE_OBSERVATION_INGRESS_PATH,
        method: 'POST',
        headers: { 'content-type': 'application/json' },
      });
      httpDrop.on('error', () => {});
      httpDrop.end(
        JSON.stringify({
          v: 1,
          id: crypto.randomUUID(),
          caller: 'fixture-reader',
          service: NODE_OBSERVATION_SERVICE,
          revision: NODE_OBSERVATION_REVISION,
          operation: 'node-plane-read',
          payload: JSON.stringify({ requestId: crypto.randomUUID() }),
        }),
      );
      await Promise.all([heldRead, droppedRead]);
      // sleeps: allow the in-flight 350ms reads to enter the handler before SIGTERM and disconnect.
      await Bun.sleep(40);
      resident.child.kill('SIGTERM');
      httpDrop.destroy();
      // sleeps: deliver a repeat SIGTERM while service.close() is draining.
      await Bun.sleep(30);
      resident.child.kill('SIGTERM');

      const result = await resident.finish();
      expect(result.code).toBe(0);
      expect(result.stderr).toBe('');
      expect(stopEvents(result.lines)).toEqual(['serving', 'stopping', 'stopped']);
      expect(result.lines.at(-1)).toMatchObject({ event: 'stopped', exitCode: 0 });
    } finally {
      await stopProcessGroup(resident.child);
    }
  }, 15_000);

  test('lingering and active worktree watches close on SIGTERM without stop-overran', async () => {
    const root = await tempRoot('resident-worktree-stop-');
    const repo = await initTempGitRepo(root);

    // Case A: SSE closed before SIGTERM -> watch is lingering (60s linger window).
    const lingeringRoot = await tempRoot('resident-worktree-linger-');
    const lingering = await spawnResidentFixture(lingeringRoot, {
      mode: 'worktree',
      worktreeRoot: repo,
      watchdogMs: 2_500,
    });
    try {
      const sse = openWorktreeSse(lingering.httpSocketPath, repo);
      await sse.firstFrame;
      sse.close();
      // sleeps: let the SSE close settle so the shared watch enters its 60s linger state.
      await Bun.sleep(80);
      const startedAt = performance.now();
      lingering.child.kill('SIGTERM');
      const result = await lingering.finish();
      expect(performance.now() - startedAt).toBeLessThan(2_000);
      expect(result.code).toBe(0);
      expect(result.stderr).toBe('');
      expect(stopEvents(result.lines)).toEqual(['serving', 'stopping', 'stopped']);
      expect(result.lines.at(-1)).toMatchObject({ event: 'stopped', exitCode: 0 });
    } finally {
      await stopProcessGroup(lingering.child);
    }

    // Case B: SSE still active when SIGTERM arrives.
    const activeRoot = await tempRoot('resident-worktree-active-');
    const active = await spawnResidentFixture(activeRoot, {
      mode: 'worktree',
      worktreeRoot: repo,
      watchdogMs: 2_500,
    });
    try {
      const sse = openWorktreeSse(active.httpSocketPath, repo);
      await sse.firstFrame;
      const startedAt = performance.now();
      active.child.kill('SIGTERM');
      const result = await active.finish();
      sse.close();
      expect(performance.now() - startedAt).toBeLessThan(2_000);
      expect(result.code).toBe(0);
      expect(result.stderr).toBe('');
      expect(stopEvents(result.lines)).toEqual(['serving', 'stopping', 'stopped']);
    } finally {
      await stopProcessGroup(active.child);
    }
  }, 25_000);

  test('repeated stop cycle with and without reads produces zero false failures', async () => {
    for (let iteration = 0; iteration < 5; iteration += 1) {
      const root = await tempRoot(`resident-cycle-${iteration}-`);
      const resident = await spawnResidentFixture(root, {
        mode: 'normal',
        delayMs: iteration % 2 === 0 ? 0 : 60,
        largePayloadBytes: iteration % 2 === 0 ? 0 : 64 * 1024,
      });
      try {
        if (iteration > 0) {
          await sendRawLocalRequest(resident.socketPath, 'node-plane-read', {
            waitResponse: iteration % 2 === 0,
            dropAfterWrite: iteration % 2 === 1,
          });
        }
        resident.child.kill('SIGTERM');
        const result = await resident.finish();
        expect(result.code).toBe(0);
        expect(result.stderr).toBe('');
        expect(stopEvents(result.lines)).toEqual(['serving', 'stopping', 'stopped']);
        expect(result.lines.at(-1)).toMatchObject({ event: 'stopped', exitCode: 0 });
      } finally {
        await stopProcessGroup(resident.child);
      }
    }
  }, 30_000);

  test('artificial close failure exits 1 with stop-failed and exact cause, never stopped', async () => {
    const root = await tempRoot('resident-close-fail-');
    const resident = await spawnResidentFixture(root, { mode: 'close-error' });
    try {
      resident.child.kill('SIGTERM');
      const result = await resident.finish();
      expect(result.code).toBe(1);
      expect(stopEvents(result.lines)).toEqual(['serving', 'stopping', 'stop-failed']);
      expect(result.lines.at(-1)).toMatchObject({
        event: 'stop-failed',
        signal: 'SIGTERM',
        exitCode: 1,
      });
      expect(String(result.lines.at(-1)?.reason)).toContain(
        'artificial-shutdown-close-failure',
      );
      expect(result.stderr).toContain('artificial-shutdown-close-failure');
    } finally {
      await stopProcessGroup(resident.child);
    }
  }, 15_000);

  test('unexpected uncaughtException exits 1 immediately with stop-failed instead of deferring to SIGTERM', async () => {
    const root = await tempRoot('resident-fatal-crash-');
    const resident = await spawnResidentFixture(root, { mode: 'fatal-error' });
    try {
      void sendRawLocalRequest(resident.socketPath, 'node-release-observation-read', {
        waitResponse: false,
      });
      const result = await resident.finish();
      expect(result.code).toBe(1);
      expect(stopEvents(result.lines)).toEqual(['serving', 'stop-failed']);
      expect(result.lines.at(-1)).toMatchObject({
        event: 'stop-failed',
        signal: 'uncaughtException',
        exitCode: 1,
      });
      expect(String(result.lines.at(-1)?.reason)).toContain('artificial-fatal-crash');
      expect(result.stderr).toContain('artificial-fatal-crash');
    } finally {
      await stopProcessGroup(resident.child);
    }
  }, 15_000);

  test('unexpected unhandledRejection exits 1 immediately with stop-failed instead of deferring to SIGTERM', async () => {
    const root = await tempRoot('resident-unhandled-rej-');
    const resident = await spawnResidentFixture(root, { mode: 'unhandled-rejection' });
    try {
      void sendRawLocalRequest(resident.socketPath, 'node-release-observation-read', {
        waitResponse: false,
      });
      const result = await resident.finish();
      expect(result.code).toBe(1);
      expect(stopEvents(result.lines)).toEqual(['serving', 'stop-failed']);
      expect(result.lines.at(-1)).toMatchObject({
        event: 'stop-failed',
        signal: 'unhandledRejection',
        exitCode: 1,
      });
      expect(String(result.lines.at(-1)?.reason)).toContain(
        'artificial-unhandled-rejection',
      );
      expect(result.stderr).toContain('artificial-unhandled-rejection');
    } finally {
      await stopProcessGroup(resident.child);
    }
  }, 15_000);
});
