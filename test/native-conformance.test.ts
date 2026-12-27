import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { MANAGED_RECIPE_SYSTEMD_RUN } from '../packages/sdk/release/test/fixtures/managed-recipe-host.ts';
import { commandText, runFiniteCommand } from '../packages/sdk/src/command.ts';
import { GATE_STAGES } from '../scripts/gate-stages.ts';
import { NATIVE_LANE_FILES, runNativeRecipe } from '../scripts/native-conformance.ts';
import { NATIVE_LANE_ENVIRONMENT } from './fixtures/native-required.ts';
import { runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

test('the native command owns its scratch, retains failure status and refuses a spent disk budget', async () => {
  for (const code of [0, 7]) {
    let root = '';
    const result = await runNativeRecipe(null, async (command) => {
      const child = await runFiniteCommand({
        argv: [
          process.execPath,
          '-e',
          `console.log(JSON.stringify({root:Bun.env.TMPDIR,required:Bun.env.DEVKIT_REQUIRE_NATIVE}));process.exit(${code});`,
        ],
        environment: command.environment,
        signal: command.signal,
        descendants: 'terminate-after-leader',
        timeoutMs: 10_000,
        output: { capture: { maxBytes: 4096 } },
      });
      const observed = JSON.parse(commandText(child, 'stdout', { trim: true }));
      root = observed.root;
      expect(observed.required).toBe('1');
      expect(existsSync(root)).toBe(true);
      return child.exitCode ?? 1;
    });
    expect(result).toBe(code);
    expect(root).not.toBe('');
    expect(existsSync(root)).toBe(false);
  }
  let executed = false;
  await expect(
    runNativeRecipe(
      {
        unit: 'devkit-run-000000000000.scope',
        manager: 'system',
        scratchBytes: 1,
        cpuPercent: 100,
      },
      async () => {
        executed = true;
        return 0;
      },
    ),
  ).rejects.toThrow('run-scratch-ceiling-exceeded');
  expect(executed).toBe(false);
});

test('native concurrency fits a single-core budget and is capped beside the installed lane', async () => {
  for (const { cpuPercent, workers } of [
    { cpuPercent: 100, workers: 1 },
    { cpuPercent: 1200, workers: 8 },
  ]) {
    let invoked = false;
    const code = await runNativeRecipe(
      {
        unit: 'devkit-run-000000000000.scope',
        manager: 'system',
        scratchBytes: 16 * 1024 * 1024,
        cpuPercent,
      },
      async (command) => {
        invoked = true;
        expect(command.argv).toContain(`--parallel=${workers}`);
        expect(command.argv).toContain(
          `--timings=${path.resolve(import.meta.dir, 'native-test-timings.json')}`,
        );
        expect(command.environment).not.toHaveProperty('declared.DEVKIT_TEST_WORKERS');
        return 17;
      },
      {},
    );
    expect(invoked).toBe(true);
    expect(code).toBe(17);
  }
});

test('a native worker override lowers the lane share of the budget and never raises it', async () => {
  for (const { requested, cpuPercent, workers } of [
    { requested: '1', cpuPercent: 1200, workers: 1 },
    { requested: '2', cpuPercent: 1200, workers: 2 },
    { requested: '2', cpuPercent: 100, workers: 1 },
    { requested: '32', cpuPercent: 1200, workers: 8 },
  ]) {
    const code = await runNativeRecipe(
      {
        unit: 'devkit-run-000000000000.scope',
        manager: 'system',
        scratchBytes: 16 * 1024 * 1024,
        cpuPercent,
      },
      async (command) => {
        expect(command.argv).toContain(`--parallel=${workers}`);
        expect(command.environment).toMatchObject({
          declared: { DEVKIT_TEST_WORKERS: requested },
        });
        return 17;
      },
      { DEVKIT_TEST_WORKERS: requested },
    );
    expect(code).toBe(17);
  }
});

test('the native recipe uses the caller environment when none is supplied', async () => {
  const module = path.resolve(import.meta.dir, '../scripts/native-conformance.ts');
  for (const workers of ['1', '2']) {
    const result = await runProcess(
      [
        process.execPath,
        '-e',
        `import {runNativeRecipe} from ${JSON.stringify(module)}; process.exit(await runNativeRecipe(null, async command => { console.log(JSON.stringify({argv:command.argv,workers:command.environment.declared.DEVKIT_TEST_WORKERS})); return 17; }));`,
      ],
      process.cwd(),
      { environmentWith: { DEVKIT_TEST_WORKERS: workers }, timeoutMs: 10_000 },
    );
    expect(result.exitCode).toBe(17);
    const command = JSON.parse(result.stdout);
    expect(command.argv).toContain(`--parallel=${workers}`);
    expect(command.workers).toBe(workers);
  }
});

test('the recipe scope waits for its command and returns the actual exit status', async () => {
  const root = await tempRoot('recipe-scope-');
  const program = path.join(root, 'systemd-run');
  const marker = path.join(root, 'completed');
  await writeFile(program, MANAGED_RECIPE_SYSTEMD_RUN);
  await chmod(program, 0o755);
  const result = await runProcess(
    [
      program,
      '--system',
      '--scope',
      '--quiet',
      '--collect',
      '--expand-environment=no',
      '--unit=fixture.scope',
      '--slice=fixture.slice',
      '--property=CPUQuota=100%',
      '--',
      process.execPath,
      '-e',
      `await Bun.sleep(20); await Bun.write(${JSON.stringify(marker)}, 'completed'); process.exit(7);`,
    ],
    root,
  );
  expect(result.exitCode).toBe(7);
  expect(await readFile(marker, 'utf8')).toBe('completed');
});

test('the gate keeps source and packed native lanes privileged and refuses missing prerequisites', async () => {
  expect(
    GATE_STAGES.filter((stage) => stage.requiresRoot).map((stage) => stage.name),
  ).toEqual(['test:runtime-generations', 'test:native']);
  const root = await tempRoot('native-missing-');
  const module = path.resolve(import.meta.dir, '../scripts/native-conformance.ts');
  const result = await runProcess(
    [
      process.execPath,
      '-e',
      `import {runNativeConformance} from ${JSON.stringify(module)}; process.exit(await runNativeConformance());`,
    ],
    process.cwd(),
    { environmentWith: { PATH: root } },
  );
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain('native-conformance-required: missing');
  expect(result.stderr).toContain('python3');
  expect(result.stderr).not.toContain('pm2');
  expect(result.stdout).not.toContain('sdk-pack-fresh');
});

test('files named on the command line replace the lane list inside the same bounded command', async () => {
  const seen: string[][] = [];
  const record = async (command: { argv: readonly string[] }) => {
    seen.push([...command.argv]);
    return 0;
  };
  const one = 'packages/sdk/release/test/dev-stands-native-systemd.test.ts';
  expect(await runNativeRecipe(null, record, {}, [one])).toBe(0);
  expect(await runNativeRecipe(null, record, {})).toBe(0);
  const files = (argv: string[]) => argv.filter((part) => part.endsWith('.test.ts'));
  expect(files(seen[0] ?? [])).toEqual([one]);
  expect(files(seen[1] ?? [])).toEqual([...NATIVE_LANE_FILES]);
  expect(seen[0]?.slice(0, 3)).toEqual(['bun', 'test', '--isolate']);
});

test('the native lane tells the tests it starts that they are inside it', async () => {
  let declared: Readonly<Record<string, string | undefined>> = {};
  await runNativeRecipe(null, async (command) => {
    if (command.environment !== 'ambient') declared = command.environment.declared;
    return 0;
  });
  expect(declared[NATIVE_LANE_ENVIRONMENT]).toBe('1');
});
