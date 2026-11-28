import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import { runProcess } from './fixtures/run-process.ts';

const workspaceRoot = path.resolve(import.meta.dir, '..');

describe('quality self-enforcement', () => {
  test('the public Biome policy processes the production package', async () => {
    const target = 'packages/sdk/src/consumer-layout.ts';
    const biome = path.join(workspaceRoot, 'node_modules', '.bin', 'biome');
    const result = await runProcess(
      [biome, 'check', '--config-path=biome.json', '--reporter=json', target],
      workspaceRoot,
    );
    if (result.exitCode !== 0) {
      throw new Error(
        `Biome self-enforcement failed (${result.exitCode}): ${result.stderr}`,
      );
    }
    const report = JSON.parse(result.stdout);
    expect(report.summary.unchanged).toBe(1);
    expect(report.summary.skipped).toBe(0);
  });
});
