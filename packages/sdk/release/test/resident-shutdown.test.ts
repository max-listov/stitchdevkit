import { beforeAll, expect, test } from 'bun:test';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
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
  RUNTIME_OWNER_INGRESS_PATH,
  RUNTIME_OWNER_REVISION,
  RUNTIME_OWNER_SERVICE,
} from '../src/runtime/owner/owner-policy.ts';

const tempRoot = temporaryRoots();
const buildTemp = temporaryRoots({ lifetime: 'file' });

let buildRoot: string;
let executable: string;
beforeAll(async () => {
  buildRoot = await buildTemp('resident-shutdown-build-');
  executable = path.join(buildRoot, 'resident-fixture');
  const { exitCode: code, stderr } = await runProcess(
    [
      process.execPath,
      'build',
      '--compile',
      path.resolve(import.meta.dir, 'fixtures/resident-held-read.ts'),
      '--outfile',
      executable,
    ],
    process.cwd(),
    { timeoutMs: 55_000 },
  );
  if (code !== 0) throw new Error(`resident fixture compilation failed: ${stderr}`);
}, 60_000);

async function stopManager(root: string) {
  const pid = Number(
    await readFile(path.join(root, 'manager.pid'), 'utf8').catch(() => ''),
  );
  if (Number.isSafeInteger(pid) && pid > 0) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH'))
        throw error;
    }
  }
}

test('manager PID readiness permits an immediate SIGTERM with confirmed cleanup', async () => {
  const root = await tempRoot('manager-readiness-');
  const child = spawnUnderTest([executable, root, '--manager-child'], {
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 30_000,
  });
  const stdout = streamText(child.stdout);
  const stderr = streamText(child.stderr);
  try {
    await until(async () => Bun.file(path.join(root, 'manager.pid')).exists());
    child.kill('SIGTERM');
    expect(await child.exited).toBe(0);
    expect(await stdout).toBe('');
    expect(await stderr).toBe('');
    expect(await readFile(path.join(root, 'manager-stopped'), 'utf8')).toBe('cancelled');
  } finally {
    await stopProcessGroup(child);
    await child.exited;
  }
}, 60_000);

test('SIGTERM ends the installed observed-targets reader and the resident process', async () => {
  const root = await tempRoot('resident-shutdown-');
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const systemctl = path.join(root, 'systemctl');
  await writeFile(
    systemctl,
    `#!/bin/sh\nexec ${quote(executable)} ${quote(root)} --manager-child\n`,
  );
  await chmod(systemctl, 0o755);
  /*
   * The manager child holds its read until it is signalled, so a resident that did not cancel
   * it would never exit: this bound is what turns that hang into a kill and a red test, not a
   * measure of how fast shutdown is on this machine.
   */
  const child = spawnUnderTest([executable, root], {
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 30_000,
  });
  let output = '';
  const stdout = (async () => {
    for await (const chunk of child.stdout) output += new TextDecoder().decode(chunk);
  })();
  const stderr = streamText(child.stderr);
  let client: ReturnType<typeof request> | undefined;
  try {
    await until(async () => output.includes('"event":"serving"'));
    client = request({
      socketPath: path.join(root, 'resident.sock.http.runtime-owner'),
      path: RUNTIME_OWNER_INGRESS_PATH,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    });
    client.on('error', () => {});
    client.on('response', (response) => response.resume());
    client.end(
      JSON.stringify({
        v: 1,
        id: crypto.randomUUID(),
        caller: 'fixture-reader',
        service: RUNTIME_OWNER_SERVICE,
        revision: RUNTIME_OWNER_REVISION,
        operation: 'observed-targets',
        payload: JSON.stringify({ requestId: crypto.randomUUID() }),
      }),
    );
    await until(async () => Bun.file(path.join(root, 'manager.pid')).exists());
    child.kill('SIGTERM');
    expect(await child.exited).toBe(0);
    await stdout;
    expect(await stderr).toBe('');
    expect(output).toContain('"event":"stopped"');
    expect(await readFile(path.join(root, 'manager-stopped'), 'utf8')).toBe('cancelled');
  } finally {
    client?.destroy();
    await stopProcessGroup(child);
    await child.exited;
    await stopManager(root);
  }
}, 60_000);
