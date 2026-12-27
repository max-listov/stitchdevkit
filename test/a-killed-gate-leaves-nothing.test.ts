import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isProcessRunning } from 'stitchkit/process';
import { processesRootedIn } from '../packages/sdk/src/run-scratch-processes.ts';
import { runScratchRoot } from '../packages/sdk/src/run-scratch-root.ts';
import { COVERAGE_LAYERS } from '../scripts/coverage-floor.ts';
import { collectProcess, spawnUnderTest } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';
import { until } from './fixtures/until.ts';

const tempRoot = temporaryRoots();
const REPOSITORY = path.resolve(import.meta.dir, '..');

/*
 * The gate's own run, started the way a person or a release transaction starts
 * it, and ended the three ways that used to leave something alive.
 *
 * A gate run starts a process supervisor inside its scratch directory (the
 * suite under test asks PM2 about the node, and PM2 answers by starting a
 * daemon). The scratch directory was removed on every exit the run could see,
 * and the supervisor was removed by nothing but the normal exit: a `SIGTERM`, or
 * a failed coverage floor that ended in `process.exit` inside the `try` that was
 * meant to give things back, left a daemon alive with its directory gone, and a
 * scope that outlived the run that opened it. Eight scopes lived two to three
 * days that way on a shared node.
 *
 * The project under run has one daemon test and three small separate-phase controls:
 * the daemon test starts a detached
 * daemon in the directory the gate points `TMPDIR` at, records its pid and
 * either finishes or waits to be killed. There is no node profile, so no scope
 * is opened; the scope's own teardown is proven where a service manager is
 * (`test/gate-scope.test.ts`).
 */
const LOW_SOURCE = 'packages/sdk/release/src/transports/low.ts';
const FUNCTIONS = 10;

async function fixtureProject(base: string, calls: number): Promise<string> {
  const project = path.join(base, 'project');
  for (const layer of COVERAGE_LAYERS)
    await mkdir(path.join(project, layer.root), { recursive: true });
  await mkdir(path.join(project, 'packages/sdk/release/test'), { recursive: true });
  await writeFile(
    path.join(project, LOW_SOURCE),
    Array.from(
      { length: FUNCTIONS },
      (_, index) => `export function f${index}() {\n  return ${index};\n}\n`,
    ).join(''),
  );
  await writeFile(
    path.join(project, 'packages/sdk/release/test/low.test.ts'),
    [
      "import { expect, test } from 'bun:test';",
      "import { mkdirSync } from 'node:fs';",
      "import os from 'node:os';",
      "import * as low from '../src/transports/low';",
      "test('the fixture suite starts a daemon and runs', async () => {",
      '  mkdirSync(os.tmpdir(), { recursive: true });',
      "  const daemon = Bun.spawn(['bun', '-e', 'setInterval(() => {}, 1000)'], {",
      '    cwd: os.tmpdir(),',
      '    detached: true,',
      "    stdout: 'ignore',",
      "    stderr: 'ignore',",
      '  });',
      '  daemon.unref();',
      '  await Bun.write(Bun.env.GATE_FIXTURE_PID_FILE ?? "", String(daemon.pid));',
      '  if (Bun.env.GATE_FIXTURE_HOLD) await Bun.sleep(120_000);',
      `  for (let index = 0; index < ${calls}; index += 1) {`,
      "    const name = 'f' + index;",
      '    expect(low[name]()).toBe(index);',
      '  }',
      '});',
      '',
    ].join('\n'),
  );
  for (const file of ['test/one.test.ts', 'test/two.test.ts', 'test/three.test.ts']) {
    await mkdir(path.dirname(path.join(project, file)), { recursive: true });
    const source = `./${path.relative(path.dirname(file), LOW_SOURCE)}`;
    await writeFile(
      path.join(project, file),
      [
        "import { expect, test } from 'bun:test';",
        `import * as low from ${JSON.stringify(source)};`,
        "test('the separate phase loads the same source', () => expect(low).toBeDefined());",
      ].join('\n'),
    );
  }
  return project;
}

async function startGate(input: { calls: number; hold: boolean }) {
  const base = await tempRoot('devkit-gate-fixture-');
  const project = await fixtureProject(base, input.calls);
  const tmp = path.join(base, 'tmp');
  const nodeRoot = path.join(base, 'no-node');
  const pidFile = path.join(base, 'daemon.pid');
  await mkdir(tmp);
  await mkdir(nodeRoot);
  const gate = spawnUnderTest(
    ['bun', path.join(REPOSITORY, 'scripts/coverage-floor.ts')],
    {
      cwd: project,
      env: {
        ...Bun.env,
        TMPDIR: tmp,
        DEVKIT_NODE_ROOT: nodeRoot,
        GATE_FIXTURE_PID_FILE: pidFile,
        ...(input.hold ? { GATE_FIXTURE_HOLD: '1' } : {}),
      },
      stdout: 'pipe',
      stderr: 'pipe',
    },
  );
  return { gate, tmp, pidFile };
}

async function gateDirectories(tmp: string): Promise<string[]> {
  /* The gate takes its scratch in the account's one root under its temporary directory. */
  return (await readdir(runScratchRoot(tmp)).catch(() => [])).filter((name) =>
    name.startsWith('gates-'),
  );
}

async function daemonOf(pidFile: string): Promise<number> {
  await until(
    async () => (await readFile(pidFile, 'utf8').catch(() => '')) !== '',
    60_000,
    'the held daemon published its pid',
  );
  const pid = Number((await readFile(pidFile, 'utf8')).trim());
  expect(Number.isInteger(pid)).toBe(true);
  return pid;
}

describe('a gate run ends with nothing of its own left alive', () => {
  test('SIGTERM while the suite runs: the daemon, the suite and the directory are gone', async () => {
    const { gate, tmp, pidFile } = await startGate({ calls: 1, hold: true });
    const daemon = await daemonOf(pidFile);
    try {
      /* Positive control: there is a gate directory and the daemon is alive inside it, so absence below is not "never there". */
      const [directory] = await gateDirectories(tmp);
      expect(directory).toBeDefined();
      const root = path.join(runScratchRoot(tmp), String(directory));
      const before = await processesRootedIn(root);
      expect(before.known && before.pids.includes(daemon)).toBe(true);
      expect(isProcessRunning(daemon)).toBe(true);

      gate.kill('SIGTERM');
      await gate.exited;

      await until(() => !isProcessRunning(daemon), 5_000, 'the daemon outlived the gate');
      expect(await gateDirectories(tmp)).toEqual([]);
      /* The suite itself, which carries the directory in its environment, is gone too. */
      const after = await processesRootedIn(root);
      expect(after.known && after.pids).toEqual([]);
    } finally {
      if (isProcessRunning(daemon)) process.kill(daemon, 'SIGKILL');
    }
  }, 120_000);

  test('a failed coverage floor: the daemon and the directory are gone and the code says failed', async () => {
    const { gate, tmp, pidFile } = await startGate({ calls: 1, hold: false });
    const daemon = await daemonOf(pidFile);
    try {
      const { exitCode, stderr } = await collectProcess(gate);
      expect(stderr).toContain('below its');
      expect(exitCode).toBe(1);
      await until(() => !isProcessRunning(daemon), 5_000, 'the daemon outlived the gate');
      expect(await gateDirectories(tmp)).toEqual([]);
    } finally {
      if (isProcessRunning(daemon)) process.kill(daemon, 'SIGKILL');
    }
  }, 120_000);

  test('a green run is the control: the same daemon is gone and the code says passed', async () => {
    const { gate, tmp, pidFile } = await startGate({ calls: FUNCTIONS, hold: false });
    const daemon = await daemonOf(pidFile);
    try {
      const { exitCode, stdout } = await collectProcess(gate);
      expect(exitCode).toBe(0);
      /* The run reports its own parallelism while the report it comes from exists. */
      expect(stdout).toContain('suite timing: 4 files');
      await until(() => !isProcessRunning(daemon), 5_000, 'the daemon outlived the gate');
      expect(await gateDirectories(tmp)).toEqual([]);
    } finally {
      if (isProcessRunning(daemon)) process.kill(daemon, 'SIGKILL');
    }
  }, 120_000);
});
