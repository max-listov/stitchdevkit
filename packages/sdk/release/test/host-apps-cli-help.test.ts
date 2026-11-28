import { expect, test } from 'bun:test';
import path from 'node:path';
import { runProcessSync } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

test('apps describes itself without node configuration but still refuses inventory without it', async () => {
  const root = await tempRoot('apps-cli-no-profile-');
  const command = (args: string[]) =>
    runProcessSync(
      [process.execPath, path.resolve(import.meta.dir, '../src/apps/cli.ts'), ...args],
      root,
      { environmentWith: { DEVKIT_NODE_ROOT: root }, timeoutMs: 30_000 },
    );
  const help = command(['--help']);
  expect(help.exitCode).toBe(0);
  expect(help.stdout).toContain('Commands:');
  const version = command(['--version']);
  expect(version.exitCode).toBe(0);
  expect(version.stdout).toMatch(/\d+\.\d+\.\d+/);
  const inventory = command(['list', '--json']);
  expect(inventory.exitCode).toBe(1);
  expect(inventory.stdout).toBe('');
  expect(JSON.parse(inventory.stderr)).toEqual({
    error: 'NODE_NOT_CONFIGURED',
    retryable: true,
    details: { message: 'This node has no installed apps profile.' },
    _hint: 'Install the DevKit node surface before using apps.',
  });
});
