import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { commandText, runFiniteCommand } from '../src/command.ts';

const tempRoot = temporaryRoots();
const CLI = path.join(import.meta.dir, '../src/update-cli.ts');

/*
 * An explicit origin, so the machine's own profile is not asked for: the subject here is the
 * consumer's receipt, and a tag with an origin is resolved without reading either of them.
 */
async function update(consumerRoot: string) {
  const origin = await tempRoot('devkit-update-origin-');
  const trustKey = path.join(origin, 'public.pem');
  await writeFile(trustKey, 'not read before the receipt is\n');
  const outcome = await runFiniteCommand({
    argv: [
      process.execPath,
      CLI,
      consumerRoot,
      '--dry-run',
      '--json',
      '--tag',
      'v9.0.0',
      '--origin',
      origin,
      '--trust-key',
      trustKey,
    ],
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 262_144 } },
    timeoutMs: 30_000,
  });
  return {
    exitCode: outcome.exitCode,
    stdout: commandText(outcome, 'stdout', { trim: true }),
  };
}

/*
 * The downgrade guard needs the installed version. A receipt that exists but cannot be read
 * leaves it unknown, and an unknown version is not a fresh consumer: the update refuses
 * with a named status instead of proceeding unguarded.
 */
test('a receipt that cannot be read refuses the update as unavailable, not as a first adoption', async () => {
  const root = await tempRoot('devkit-unreadable-installation-');
  await mkdir(path.join(root, '.devkit/dependencies.json'), { recursive: true });
  const refused = await update(root);
  expect(refused.exitCode).toBe(1);
  expect(JSON.parse(refused.stdout)).toMatchObject({
    result: {
      status: 'installation-unavailable',
      detail: '.devkit/dependencies.json cannot be read',
    },
    tag: 'v9.0.0',
  });
});

test('a receipt that reads but is not valid keeps its own corrupt refusal', async () => {
  const root = await tempRoot('devkit-corrupt-installation-');
  await mkdir(path.join(root, '.devkit'), { recursive: true });
  await writeFile(path.join(root, '.devkit/dependencies.json'), '{ not json');
  const refused = await update(root);
  expect(refused.exitCode).toBe(1);
  expect(JSON.parse(refused.stdout)).toMatchObject({
    result: { status: 'installation-corrupt' },
  });
});
