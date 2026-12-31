import { expect, test } from 'bun:test';
import { chmod, mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isProcessRunning } from 'stitchkit/process';
import {
  runProcess,
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until, untilPid } from '../../../../test/fixtures/until.ts';
import { errnoCodeOf } from '../../src/os-errno.ts';
import { cachedBuildBinary } from './fixtures/compiled-binary.ts';

/*
 * SIGKILL reaches no handler, so a killed `devkit run --shards` cannot stop what it started. The
 * tests it left went on for minutes on a shared machine, with the place of the run already given
 * to the next one.
 */
const tempRoot = temporaryRoots();
const SOURCE = path.resolve(import.meta.dir, '../src');
const RUN_PLACE_CLI = path.join(SOURCE, 'node/run-place-cli.ts');
const SHARDS = path.join(SOURCE, 'node/bun-test-shards.ts');
const LAUNCHER = path.join(SOURCE, 'node/run-launcher.ts');
const GONE_WITHIN_MS = 8_000;

/** A test file that writes its own process and one it started, and then waits for a minute. */
async function hangingTest(suite: string, name: string): Promise<[string, string]> {
  const own = path.join(suite, `${name}.pid`);
  const started = path.join(suite, `${name}-started.pid`);
  await writeFile(
    path.join(suite, `${name}.test.ts`),
    [
      "import { test } from 'bun:test';",
      "import { writeFileSync } from 'node:fs';",
      "test('waits', async () => {",
      "  const child = Bun.spawn(['sleep', '60'], { stdout: 'ignore', stderr: 'ignore' });",
      `  writeFileSync(${JSON.stringify(started)}, String(child.pid));`,
      `  writeFileSync(${JSON.stringify(own)}, String(process.pid));`,
      '  await child.exited;',
      '}, 60_000);',
      '',
    ].join('\n'),
  );
  return [own, started];
}

async function suiteWith(hanging: readonly string[], quick: readonly string[] = []) {
  const base = await tempRoot('devkit-killed-shards-');
  const suite = path.join(base, 'suite');
  const cache = path.join(base, 'cache');
  await mkdir(suite);
  await mkdir(cache);
  const pidFiles = (
    await Promise.all(hanging.map((name) => hangingTest(suite, name)))
  ).flat();
  for (const name of quick)
    await writeFile(
      path.join(suite, `${name}.test.ts`),
      "import { test } from 'bun:test'; test('quick', () => {});\n",
    );
  return { base, suite, pidFiles, environment: { ...Bun.env, XDG_CACHE_HOME: cache } };
}

const shardedRun = (options: readonly string[]) => [
  '--label',
  'killed-shards',
  '--kind',
  'test',
  '--observe-only',
  ...options,
  '--',
  process.execPath,
  'test',
  '.',
];

/** End a process a failed test left. One that is reaped after it was seen is gone already, which is what is asked. */
function killIfThere(pid: number): void {
  if (!isProcessRunning(pid)) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch (error) {
    if (errnoCodeOf(error) !== 'ESRCH') throw error;
  }
}

/** Start `argv`, kill it alone once every test waits, and say that all of them went with it. */
async function killAndExpectNothingLeft(
  argv: readonly [string, ...string[]],
  suite: Awaited<ReturnType<typeof suiteWith>>,
): Promise<void> {
  const run = spawnUnderTest([...argv], {
    cwd: suite.suite,
    env: suite.environment,
    stdout: 'ignore',
    stderr: 'ignore',
  });
  const pids: number[] = [];
  try {
    for (const file of suite.pidFiles) pids.push(await untilPid(file, 30_000));
    expect(pids.every((pid) => isProcessRunning(pid))).toBe(true);
    process.kill(run.pid, 'SIGKILL');
    await run.exited;
    await until(
      () => pids.every((pid) => !isProcessRunning(pid)),
      GONE_WITHIN_MS,
      'every test process and what it started ended with the killed run',
    );
  } finally {
    await stopProcessGroup(run);
    for (const pid of pids) killIfThere(pid);
  }
}

test('two shards of a killed run end with it, and so does what their tests started', async () => {
  const suite = await suiteWith(['first', 'second']);
  await killAndExpectNothingLeft(
    [process.execPath, RUN_PLACE_CLI, ...shardedRun(['--shards', '2'])],
    suite,
  );
}, 60_000);

test('one process without a division ends with its killed run', async () => {
  const suite = await suiteWith(['only']);
  await killAndExpectNothingLeft(
    [process.execPath, RUN_PLACE_CLI, ...shardedRun(['--shards', '1'])],
    suite,
  );
}, 60_000);

test('the files that run alone after the shards end with their killed run', async () => {
  const suite = await suiteWith(['lonely'], ['quick-a', 'quick-b']);
  await killAndExpectNothingLeft(
    [
      process.execPath,
      RUN_PLACE_CLI,
      ...shardedRun(['--shards', '2', '--alone', 'lonely.test.ts']),
    ],
    suite,
  );
}, 60_000);

test('the installed program of a node takes its shards with it', async () => {
  const suite = await suiteWith(['first', 'second']);
  const binary = path.join(suite.base, 'stitchdevkit-node');
  await cachedBuildBinary({ sourceRoot: SOURCE })(
    path.join(SOURCE, 'node/commands/multicall-cli.ts'),
    binary,
  );
  await chmod(binary, 0o755);
  const devkit = path.join(suite.base, 'devkit');
  await symlink(binary, devkit);
  await killAndExpectNothingLeft(
    [devkit, 'run', ...shardedRun(['--shards', '2'])],
    suite,
  );
}, 120_000);

/*
 * In a scope the run starts DevKit once more, and the shards belong to that second process. The
 * killed one is its launcher, which nothing but the second one itself can miss.
 */
test('the second DevKit inside a scope ends its shards when the one that started it is killed', async () => {
  const suite = await suiteWith(['first', 'second'], ['environment']);
  const seen = path.join(suite.base, 'launcher.txt');
  await writeFile(
    path.join(suite.suite, 'environment.test.ts'),
    [
      "import { test } from 'bun:test';",
      `import { RUN_LAUNCHER_ENVIRONMENT } from ${JSON.stringify(LAUNCHER)};`,
      "test('is not told of the launcher', () =>",
      `  Bun.write(${JSON.stringify(seen)}, Bun.env[RUN_LAUNCHER_ENVIRONMENT] ?? 'absent'));`,
      '',
    ].join('\n'),
  );
  const inner = path.join(suite.base, 'inner.ts');
  await writeFile(
    inner,
    [
      `import { runShardedBunTestInNodePlace } from ${JSON.stringify(SHARDS)};`,
      'await runShardedBunTestInNodePlace({',
      "  label: 'killed-shards', kind: 'test', shards: 3, runtimeMaxSeconds: 600,",
      "  argv: [process.execPath, 'test', '.'], report: () => {},",
      "  deps: { held: () => ({ unit: 'devkit-run-0123456789ab.scope', manager: 'system', scratchBytes: 1024, cpuPercent: 400 }) },",
      '});',
      '',
    ].join('\n'),
  );
  const outer = path.join(suite.base, 'outer.ts');
  await writeFile(
    outer,
    [
      `import { RUN_LAUNCHER_ENVIRONMENT } from ${JSON.stringify(LAUNCHER)};`,
      `await Bun.spawn([process.execPath, ${JSON.stringify(inner)}], {`,
      "  stdin: 'ignore', stdout: 'ignore', stderr: 'ignore',",
      '  env: { ...Bun.env, [RUN_LAUNCHER_ENVIRONMENT]: String(process.pid) },',
      '}).exited;',
      '',
    ].join('\n'),
  );
  await killAndExpectNothingLeft([process.execPath, outer], suite);
  expect(await Bun.file(seen).text()).toBe('absent');
}, 60_000);

test('a process that outlives its parent lives on during a sharded test as it does under bun test', async () => {
  const suite = await suiteWith([], ['quick']);
  await writeFile(
    path.join(suite.suite, 'outlives.test.ts'),
    [
      "import { expect, test } from 'bun:test';",
      "import { isProcessRunning } from 'stitchkit/process';",
      "test('the child of an ended parent lives', async () => {",
      `  const parent = Bun.spawnSync([process.execPath, '-e', "const c = Bun.spawn(['sleep', '60'], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' }); c.unref(); console.log(c.pid); process.exit(0)"]);`,
      '  const pid = Number(parent.stdout.toString());',
      "  // sleeps: the window in which a child tied to its parent's life would have ended.",
      '  await Bun.sleep(300);',
      '  expect(isProcessRunning(pid)).toBe(true);',
      "  process.kill(pid, 'SIGKILL');",
      '});',
      '',
    ].join('\n'),
  );
  await mkdir(path.join(suite.suite, 'node_modules'));
  await symlink(
    path.dirname(
      path.dirname(path.dirname(Bun.resolveSync('stitchkit/process', import.meta.dir))),
    ),
    path.join(suite.suite, 'node_modules/stitchkit'),
  );
  const ways: readonly [string, ...string[]][] = [
    [process.execPath, 'test', '.'],
    [process.execPath, RUN_PLACE_CLI, ...shardedRun(['--shards', '2'])],
  ];
  for (const argv of ways) {
    const result = await runProcess([...argv], suite.suite, {
      environmentWith: { XDG_CACHE_HOME: suite.environment.XDG_CACHE_HOME },
      timeoutMs: 40_000,
    });
    expect(result.stderr).toContain('2 pass');
    expect(result.exitCode).toBe(0);
  }
}, 90_000);
