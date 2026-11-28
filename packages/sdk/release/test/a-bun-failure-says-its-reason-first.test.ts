import { expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  BUN_FAILURE_DETAIL_MAX,
  bunFailureDetail,
} from '../src/terminal/bun-failure-detail.ts';

const tempRoot = temporaryRoots();

/*
 * The worker is a minified bundle: what Bun prints for an error thrown from it is the source
 * lines around the throw, each as long as the bundle line, and only then the message.
 */
async function crashOfAMinifiedBundle(): Promise<{ stderr: string; exitCode: number }> {
  const root = await tempRoot('worker-failure-');
  const filler = Array.from({ length: 900 }, (_, index) => `var v${index}=${index}`).join(
    ';',
  );
  const script = path.join(root, 'update.js');
  await writeFile(
    script,
    [
      ...Array.from({ length: 5 }, () => filler),
      `${filler};async function f(){throw Error("Target updater archive checksum mismatch: dist.tgz is aa, suite expects bb",{cause:Error("the archive was cut short")})};${filler}`,
      'console.error("\\u2192 v1.2.3 resolved from explicit-tag");await f();',
    ].join('\n'),
  );
  const result = await runProcess([process.execPath, script], root);
  return { stderr: result.stderr, exitCode: result.exitCode ?? 1 };
}

test('a crash of the bundle leads with its reasons and keeps no source frame', async () => {
  const crash = await crashOfAMinifiedBundle();
  expect(crash.stderr.slice(0, BUN_FAILURE_DETAIL_MAX)).not.toContain(
    'checksum mismatch',
  );
  const detail = bunFailureDetail(crash.stderr, crash.exitCode);
  expect(detail.startsWith('error: Target updater archive checksum mismatch')).toBeTrue();
  expect(detail).toContain('error: the archive was cut short');
  expect(detail).toContain('→ v1.2.3 resolved from explicit-tag');
  expect(detail).not.toContain('var v0=0');
  expect(detail.length).toBeLessThanOrEqual(BUN_FAILURE_DETAIL_MAX);
});

test('a stderr that names no reason is kept from its end', () => {
  const stderr = `${'progress line\n'.repeat(1000)}the last thing the worker said`;
  const detail = bunFailureDetail(stderr, 1);
  expect(detail.endsWith('the last thing the worker said')).toBeTrue();
  expect(detail.length).toBeLessThanOrEqual(BUN_FAILURE_DETAIL_MAX);
  expect(bunFailureDetail('', 7)).toBe('process-failed:7');
});
