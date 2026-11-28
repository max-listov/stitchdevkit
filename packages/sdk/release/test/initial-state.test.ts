import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  initialStateValue,
  readInitialStateFile,
  verifyInitialState,
} from '../src/adapters/pm2-initial-state.ts';

const tempRoot = temporaryRoots();
const content = 'TEMP_DIR=./temp\nMEDIA_DIR=../media\nSECRET=never-print-this\n';
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
async function fixture() {
  const root = await tempRoot('initial-state-');
  const file = path.join(root, '.env');
  await writeFile(file, content);
  await mkdir(path.join(root, 'temp'));
  return { root, file, declaration: { path: file, sha256: digest(content) } };
}

test('static file source preserves caller absence and verifies state at recovery', async () => {
  const { root, declaration } = await fixture();
  const { values, evidence } = await readInitialStateFile(declaration, Date.now() + 1);
  expect(initialStateValue('TEMP_DIR', {}, values)).toBe('./temp');
  expect(initialStateValue('TEMP_DIR', { TEMP_DIR: './temp' }, values)).toBe('./temp');
  const declared = {
    name: 'worker',
    pid: 1,
    startedAt: 1,
    root,
    artifacts: {},
    statePaths: { TEMP_DIR: path.join(root, 'temp') },
    stateEnvironmentFile: evidence,
    configuration: {
      name: 'worker',
      script: path.join(root, 'worker.js'),
      cwd: root,
      env: {},
      interpreter: 'node',
    },
  };
  await verifyInitialState(declared);
  expect(declared.configuration.env).toEqual({});
  await rm(path.join(root, 'temp'), { recursive: true });
  await expect(verifyInitialState(declared)).rejects.toThrow();
  expect(await readInitialStateFile(undefined)).toEqual({
    values: {},
    evidence: undefined,
  });
  expect(initialStateValue('TEMP_DIR', {}, {})).toBeUndefined();
});

test('stale, changed, oversized and non-file configuration refuses without content in errors', async () => {
  const { root, file, declaration } = await fixture();
  await expect(readInitialStateFile(declaration, 0)).rejects.toThrow(
    'after predecessor startup',
  );
  await expect(
    readInitialStateFile({ ...declaration, sha256: '0'.repeat(64) }),
  ).rejects.toThrow('identity changed');
  await expect(readInitialStateFile({ ...declaration, path: root })).rejects.toThrow(
    'bounded regular file',
  );
  await writeFile(file, 'x'.repeat(65537));
  await expect(readInitialStateFile(declaration)).rejects.toThrow('bounded regular file');
  await unlink(file);
  await expect(readInitialStateFile(declaration)).rejects.toThrow();
});

test('conflicting caller values and expansion never guess effective configuration', () => {
  expect(() =>
    initialStateValue('TEMP_DIR', { TEMP_DIR: './other' }, { TEMP_DIR: './temp' }),
  ).toThrow('conflicts');
  expect(() => initialStateValue('TEMP_DIR', {}, { TEMP_DIR: '$ROOT/temp' })).toThrow(
    'expansion',
  );
});

test('recovery rejects moved configuration and state symlinks even with identical config bytes', async () => {
  const { root, declaration } = await fixture();
  const link = path.join(root, 'config-link');
  await symlink(declaration.path, link);
  const { evidence } = await readInitialStateFile({ ...declaration, path: link });
  const stateLink = path.join(root, 'state-link');
  await symlink(path.join(root, 'temp'), stateLink);
  const declared = {
    name: 'worker',
    pid: 1,
    startedAt: 1,
    root,
    artifacts: {},
    statePaths: { STATE: path.join(root, 'temp') },
    stateEnvironmentFile: evidence,
    configuration: {
      name: 'worker',
      script: path.join(root, 'worker.js'),
      cwd: root,
      env: { STATE: stateLink },
      interpreter: 'node',
    },
  };
  await verifyInitialState(declared);
  const other = path.join(root, 'other');
  await mkdir(other);
  await unlink(stateLink);
  await symlink(other, stateLink);
  await expect(verifyInitialState(declared)).rejects.toThrow('state path changed');
  await writeFile(path.join(root, 'other.env'), content);
  await unlink(link);
  await symlink(path.join(root, 'other.env'), link);
  await expect(verifyInitialState(declared)).rejects.toThrow(
    'configuration path changed',
  );
});
