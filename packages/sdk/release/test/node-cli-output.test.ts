import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';

const fixture = path.join(import.meta.dir, 'fixtures', 'large-cli-output.ts');

async function fixtureOutput(): Promise<string> {
  const { exitCode, stdout, stderr } = await runProcess(
    [process.execPath, fixture],
    process.cwd(),
    { exact: true },
  );
  expect(exitCode).toBe(0);
  expect(stderr).toBe('');
  return stdout;
}

describe('complete node CLI output', () => {
  test('flushes 100 sequential and bounded-concurrent child process documents', async () => {
    for (let index = 0; index < 100; index += 1) {
      const output = await fixtureOutput();
      expect(JSON.parse(output)).toMatchObject({
        schema: 'large-cli-output/v1',
        records: { length: 40_000 },
      });
    }
    const concurrent = await Promise.all(
      Array.from({ length: 8 }, () => fixtureOutput()),
    );
    expect(concurrent.every((output) => output.endsWith('\n'))).toBeTrue();
  }, 30_000);
});
