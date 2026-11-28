import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import { runProcess } from './fixtures/run-process.ts';

const workspaceRoot = path.resolve(import.meta.dir, '..');

describe('root CLI contracts', () => {
  test('consumer updater requires an explicit suite and rejects unknown arguments', async () => {
    const missingSuite = await runProcess(
      ['bun', 'scripts/consumer-update.ts', '/tmp/consumer'],
      workspaceRoot,
    );
    expect(missingSuite.exitCode).toBe(1);
    expect(missingSuite.stderr).toContain('Usage: bun run consumer:update');

    const unknown = await runProcess(
      [
        'bun',
        'scripts/consumer-update.ts',
        '/tmp/consumer',
        '--suite',
        '/tmp/suite.json',
        '--unknown',
      ],
      workspaceRoot,
    );
    expect(unknown.exitCode).toBe(1);
    expect(unknown.stderr).toContain('Usage: bun run consumer:update');
  });

  test('release origin commands reject incomplete invocations before side effects', async () => {
    const origin = await runProcess(
      ['bun', 'packages/sdk/src/release-origin-cli.ts'],
      workspaceRoot,
    );
    expect(origin.exitCode).toBe(1);
    expect(origin.stderr).toContain('Usage: stitchdevkit-origin');

    const publish = await runProcess(['bun', 'scripts/origin-publish.ts'], workspaceRoot);
    expect(publish.exitCode).toBe(1);
    expect(publish.stderr).toContain('Usage: bun run origin:publish');
  });
});
