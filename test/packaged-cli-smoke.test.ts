import { expect, test } from 'bun:test';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runInstalledCli } from '../scripts/packaged-cli-smoke.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

test('PATH probe distinguishes executable JavaScript from a lost interpreter or mode', async () => {
  const root = await tempRoot('cli-path-probe-');
  const bin = path.join(root, 'node_modules/.bin/probe');
  await mkdir(path.dirname(bin), { recursive: true });
  const body = 'console.log("CLI reached");\n';
  await writeFile(bin, `#!/usr/bin/env bun\n${body}`);
  await chmod(bin, 0o755);
  const valid = await runInstalledCli(root, 'probe', []);
  expect(valid.exitCode).toBe(0);
  expect(valid.stdout).toBe('CLI reached');
  await writeFile(bin, body);
  const noInterpreter = await runInstalledCli(root, 'probe', []);
  expect(noInterpreter.exitCode).toBe(2);
  expect(noInterpreter.stderr).toContain('Syntax error');
  await writeFile(bin, `#!/usr/bin/env bun\n${body}`);
  await chmod(bin, 0o644);
  const noPermission = await runInstalledCli(root, 'probe', []);
  expect(noPermission.exitCode).toBe(126);
  expect(noPermission.stderr).toContain('Permission denied');
});
