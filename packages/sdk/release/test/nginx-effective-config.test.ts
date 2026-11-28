import { expect, test } from 'bun:test';
import { chmod, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { readNginxEffectiveConfig } from '../src/node/nginx/nginx-effective-config.ts';

const tempRoot = temporaryRoots();

/** An executable standing in for nginx: `body` is its shell script. */
async function fakeNginx(body: string): Promise<string> {
  const root = await tempRoot('fake-nginx-');
  const executable = path.join(root, 'nginx');
  await writeFile(executable, `#!/bin/sh\n${body}\n`);
  await chmod(executable, 0o755);
  return executable;
}

test('the dump is asked for with -T and returned as text', async () => {
  const executable = await fakeNginx('echo "args=$*"; echo "server { listen 80; }"');
  expect(await readNginxEffectiveConfig(executable)).toEqual({
    status: 'ok',
    text: 'args=-T\nserver { listen 80; }',
  });
});

test('a failing nginx is unavailable, not an empty configuration', async () => {
  const executable = await fakeNginx(
    'echo "nginx: configuration file test failed" >&2; exit 1',
  );
  expect(await readNginxEffectiveConfig(executable)).toEqual({ status: 'unavailable' });
});

test('a dump past the output bound is refused rather than buffered whole', async () => {
  const executable = await fakeNginx('head -c 2097152 /dev/zero | tr "\\0" "x"');
  await expect(readNginxEffectiveConfig(executable)).rejects.toThrow(
    'host-command-output-budget-exceeded',
  );
});
