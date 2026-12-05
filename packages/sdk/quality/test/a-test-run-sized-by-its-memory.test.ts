import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { cgroupMemoryLimitMb } from '../../src/cgroup-memory-limit.ts';
import {
  countTestFiles,
  decideWorkers,
  UNBOUNDED_WORKER_CAP,
} from '../src/test-runner.ts';

/*
 * Consumers ran `bun test` one file at a time; in parallel their suites finish
 * two to three times sooner. The worker count is the part that can hurt: inside a
 * release scope `os.cpus()` still reports the whole machine while `MemoryMax`
 * without swap kills a tree that outgrows it. These tests hold the decision.
 */

const tempRoot = temporaryRoots();
async function scratch() {
  const root = await tempRoot('quality-test-runner-');
  return root;
}

describe('a test run is sized by the memory it was given', () => {
  test('a 2 GiB scope on a 12-core machine gets five workers, not twelve', () => {
    const decision = decideWorkers({ cores: 12, memoryLimitMb: 2048, testFiles: 19 });
    expect(decision.workers).toBe(5);
    expect(decision.reason).toContain('2048 MiB / 384 per worker = 5');
  });

  test('without a memory limit the count stops at the cap', () => {
    expect(
      decideWorkers({ cores: 64, memoryLimitMb: null, testFiles: 300 }).workers,
    ).toBe(UNBOUNDED_WORKER_CAP);
  });

  test('a worker with no file to run is not started', () => {
    expect(decideWorkers({ cores: 12, memoryLimitMb: null, testFiles: 3 }).workers).toBe(
      3,
    );
    expect(decideWorkers({ cores: 12, memoryLimitMb: null, testFiles: 0 }).workers).toBe(
      1,
    );
  });

  test('a limit smaller than one worker still runs one, and fewer cores bound it', () => {
    expect(decideWorkers({ cores: 12, memoryLimitMb: 200, testFiles: 9 }).workers).toBe(
      1,
    );
    expect(decideWorkers({ cores: 2, memoryLimitMb: 8192, testFiles: 9 }).workers).toBe(
      2,
    );
  });

  test('an explicit count wins, and a nonsense one is refused', () => {
    expect(
      decideWorkers({ cores: 12, memoryLimitMb: 512, testFiles: 9, requested: 6 })
        .workers,
    ).toBe(6);
    expect(() =>
      decideWorkers({ cores: 12, memoryLimitMb: null, testFiles: 9, requested: 0 }),
    ).toThrow('test-workers-invalid');
  });

  test('the tightest memory.max on the cgroup path is the limit', async () => {
    const root = await scratch();
    const scope = 'system.slice/build.slice/run-1.scope';
    await mkdir(path.join(root, scope), { recursive: true });
    await writeFile(path.join(root, 'system.slice/memory.max'), 'max\n');
    await writeFile(
      path.join(root, 'system.slice/build.slice/memory.max'),
      `${6144 * 1024 * 1024}\n`,
    );
    await writeFile(path.join(root, scope, 'memory.max'), `${2048 * 1024 * 1024}\n`);
    const proc = path.join(root, 'cgroup');
    await writeFile(proc, `0::/${scope}\n`);
    expect(await cgroupMemoryLimitMb({ procCgroup: proc, cgroupRoot: root })).toBe(2048);
    /* Negative control: an unbounded path reads as no limit, not as zero. */
    await writeFile(path.join(root, scope, 'memory.max'), 'max\n');
    await writeFile(path.join(root, 'system.slice/build.slice/memory.max'), 'max\n');
    expect(await cgroupMemoryLimitMb({ procCgroup: proc, cgroupRoot: root })).toBeNull();
  });

  test('test files are counted the way bun finds them, skipping dependencies', async () => {
    const root = await scratch();
    await mkdir(path.join(root, 'src/deep'), { recursive: true });
    await mkdir(path.join(root, 'node_modules/pkg'), { recursive: true });
    await writeFile(path.join(root, 'src/a.test.ts'), '');
    await writeFile(path.join(root, 'src/deep/b.spec.tsx'), '');
    await writeFile(path.join(root, 'src/c_test_.js'), '');
    await writeFile(path.join(root, 'src/helper.ts'), '');
    await writeFile(path.join(root, 'node_modules/pkg/x.test.ts'), '');
    expect(await countTestFiles([root])).toBe(3);
    expect(await countTestFiles([path.join(root, 'src/a.test.ts')])).toBe(1);
  });

  test('the command runs the suite in parallel and returns its exit code', async () => {
    const root = await scratch();
    await writeFile(
      path.join(root, 'pass.test.ts'),
      "import { test } from 'bun:test'; test('ok', () => {});\n",
    );
    const cli = path.resolve(import.meta.dir, '../src/semantic-cli.ts');
    const { exitCode: code, stderr } = await runProcess(['bun', cli, 'test'], root, {
      timeoutMs: 25_000,
    });
    expect(code).toBe(0);
    expect(stderr).toContain('→ tests: 1 worker(s)');
    /* Negative control: a failing file is a failing command. */
    await writeFile(
      path.join(root, 'fail.test.ts'),
      "import { expect, test } from 'bun:test'; test('no', () => expect(1).toBe(2));\n",
    );
    const red = await runProcess(['bun', cli, 'test'], root, { timeoutMs: 25_000 });
    expect(red.exitCode).not.toBe(0);
  }, 60_000);
});
