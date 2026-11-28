import { describe, expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  MAX_REQUEST_BYTES,
  readWorkloadLaunchRequest,
} from '../src/run/workload/launch-request.ts';
import { launchRequest } from './fixtures/launch-request.ts';

const tempRoot = temporaryRoots();

async function failure(attempt: Promise<unknown>): Promise<Error> {
  try {
    await attempt;
  } catch (error) {
    if (error instanceof Error) return error;
    throw error;
  }
  throw new Error('test-request-was-accepted');
}

/** The request document padded with trailing whitespace to exactly `bytes`. */
function document(bytes: number): string {
  const text = JSON.stringify(launchRequest());
  if (text.length > bytes) throw new Error('test-document-larger-than-its-budget');
  return text + ' '.repeat(bytes - text.length);
}

describe('the launcher reads a request only from a regular file within its budget', () => {
  test('the budget is one mebibyte', () => {
    expect(MAX_REQUEST_BYTES).toBe(1_048_576);
  });

  test('a valid document is parsed', async () => {
    const root = await tempRoot('launch-request-');
    const file = path.join(root, 'request.json');
    await writeFile(file, JSON.stringify(launchRequest({ label: 'read' })));
    expect(await readWorkloadLaunchRequest(file)).toEqual(
      launchRequest({ label: 'read' }),
    );
  });

  test('a document of exactly the budget is accepted and one byte more is refused', async () => {
    const root = await tempRoot('launch-request-');
    const exact = path.join(root, 'exact.json');
    const over = path.join(root, 'over.json');
    await writeFile(exact, document(400));
    await writeFile(over, document(401));
    expect((await readWorkloadLaunchRequest(exact, 400)).label).toBe('launch-fixture');
    expect((await failure(readWorkloadLaunchRequest(over, 400))).message).toBe(
      'run-workload-request-budget-exceeded',
    );
  });

  test('a directory is not a request', async () => {
    const root = await tempRoot('launch-request-');
    const directory = path.join(root, 'request.json');
    await mkdir(directory);
    expect((await failure(readWorkloadLaunchRequest(directory))).message).toBe(
      'run-workload-request-budget-exceeded',
    );
  });

  test('a symlink is not followed, even to a valid document', async () => {
    const root = await tempRoot('launch-request-');
    const real = path.join(root, 'real.json');
    const link = path.join(root, 'link.json');
    await writeFile(real, JSON.stringify(launchRequest()));
    await symlink(real, link);
    expect(await readWorkloadLaunchRequest(real)).toEqual(launchRequest());
    const refusal = await failure(readWorkloadLaunchRequest(link));
    expect(refusal).toMatchObject({ code: 'ELOOP' });
  });

  test('a file that does not exist is the native failure', async () => {
    const root = await tempRoot('launch-request-');
    expect(
      await failure(readWorkloadLaunchRequest(path.join(root, 'absent.json'))),
    ).toMatchObject({ code: 'ENOENT' });
  });

  test('bytes that are not strict UTF-8 are refused, not repaired', async () => {
    const root = await tempRoot('launch-request-');
    const file = path.join(root, 'request.json');
    await writeFile(file, Buffer.from([0x7b, 0xff, 0x7d]));
    const refusal = await failure(readWorkloadLaunchRequest(file));
    expect(refusal).toBeInstanceOf(TypeError);
    expect(refusal.message).toContain('utf-8');
  });

  test('a document that is not JSON or not a request is the parser failure', async () => {
    const root = await tempRoot('launch-request-');
    const broken = path.join(root, 'broken.json');
    const foreign = path.join(root, 'foreign.json');
    await writeFile(broken, '{"schema":');
    await writeFile(foreign, JSON.stringify({ ...launchRequest(), extra: true }));
    expect(await failure(readWorkloadLaunchRequest(broken))).toBeInstanceOf(SyntaxError);
    expect((await failure(readWorkloadLaunchRequest(foreign))).name).toBe('ZodError');
  });
});
