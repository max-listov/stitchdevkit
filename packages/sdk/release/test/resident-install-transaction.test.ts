import { expect, test } from 'bun:test';
import { mkdir, readFile, readlink, symlink, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { residentInstallTransaction } from '../src/node/resident/install-transaction.ts';

const tempRoot = temporaryRoots();

test('recovery refuses to overwrite a catalog changed outside its fence', async () => {
  const targetRoot = await tempRoot('reader-transaction-');
  const paths = hostAppsPlatformPaths({ targetRoot });
  await mkdir(paths.stateRoot, { recursive: true });
  await mkdir(path.dirname(paths.profileFile), { recursive: true });
  const catalog = path.join(paths.stateRoot, 'catalog.json');
  await writeFile(catalog, 'revision one');
  await writeFile(paths.profileFile, 'old profile');
  const transaction = residentInstallTransaction({ paths, platform: 'linux' });
  await transaction.begin([paths.profileFile]);
  transaction.beginSwitch();
  await writeFile(paths.profileFile, 'candidate profile');
  await writeFile(catalog, 'concurrent publication');
  await expect(transaction.recover()).rejects.toThrow(
    'resident-install-rollback-refused: catalog changed',
  );
  expect(await readFile(catalog, 'utf8')).toBe('concurrent publication');
  expect(await readFile(paths.profileFile, 'utf8')).toBe('candidate profile');
});

test('a committed reader is not rolled back by a later publication failure', async () => {
  const targetRoot = await tempRoot('reader-transaction-');
  const paths = hostAppsPlatformPaths({ targetRoot });
  await mkdir(paths.stateRoot, { recursive: true });
  await mkdir(path.dirname(paths.profileFile), { recursive: true });
  await writeFile(paths.profileFile, 'old profile');
  const transaction = residentInstallTransaction({ paths, platform: 'linux' });
  await transaction.begin([paths.profileFile]);
  transaction.beginSwitch();
  await writeFile(paths.profileFile, 'accepted profile');
  transaction.commit();
  await transaction.recover();
  expect(await readFile(paths.profileFile, 'utf8')).toBe('accepted profile');
});

test('cancellation after capture and before switch preserves outside state and never restarts the resident', async () => {
  const targetRoot = await tempRoot('reader-transaction-');
  const paths = hostAppsPlatformPaths({ targetRoot });
  await mkdir(paths.stateRoot, { recursive: true });
  await mkdir(path.dirname(paths.profileFile), { recursive: true });
  await writeFile(paths.profileFile, 'old profile');
  let managerCalls = 0;
  const transaction = residentInstallTransaction({
    paths,
    platform: 'linux',
    systemd: {
      run: async () => {
        managerCalls += 1;
      },
      capture: async () => {
        managerCalls += 1;
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    },
  });
  await transaction.begin([paths.profileFile]);
  await writeFile(paths.profileFile, 'outside writer');
  await transaction.recover();
  expect(managerCalls).toBe(0);
  expect(await readFile(paths.profileFile, 'utf8')).toBe('outside writer');
});

test('rollback action failures preserve every independent restoration and aggregate the causes', async () => {
  const targetRoot = await tempRoot('reader-transaction-');
  const paths = hostAppsPlatformPaths({ targetRoot });
  await mkdir(paths.stateRoot, { recursive: true });
  await mkdir(path.dirname(paths.profileFile), { recursive: true });
  await mkdir(paths.libraryRoot, { recursive: true });
  const current = path.join(paths.libraryRoot, 'current');
  const ownership = path.join(paths.stateRoot, 'ownership.json');
  await symlink('previous', current);
  await writeFile(paths.profileFile, 'old profile');
  await writeFile(ownership, 'old ownership');
  const transaction = residentInstallTransaction({
    paths,
    platform: 'linux',
    restoreResident: false,
  });
  await transaction.begin([current, paths.profileFile, ownership]);
  transaction.beginSwitch();
  await unlink(current);
  await symlink('failed-candidate', current);
  await writeFile(paths.profileFile, 'candidate profile');
  await writeFile(ownership, 'candidate ownership');
  const actions: string[] = [];
  transaction.onRollback(async () => {
    actions.push('first');
  });
  transaction.onRollback(async () => {
    actions.push('second');
    throw new Error('node-update-scheduler-launchd-read-unavailable');
  });
  transaction.onRollback(async () => {
    actions.push('third');
    throw new Error('independent rollback failed');
  });
  await expect(transaction.recover()).rejects.toThrow(
    'resident-install-rollback-incomplete: independent rollback failed; node-update-scheduler-launchd-read-unavailable',
  );
  expect(actions).toEqual(['third', 'second', 'first']);
  expect(await readlink(current)).toBe('previous');
  expect(await readFile(paths.profileFile, 'utf8')).toBe('old profile');
  expect(await readFile(ownership, 'utf8')).toBe('old ownership');
});

test('an unrestorable file does not prevent restoration of later independent files', async () => {
  const targetRoot = await tempRoot('reader-transaction-');
  const paths = hostAppsPlatformPaths({ targetRoot });
  await mkdir(paths.stateRoot, { recursive: true });
  await mkdir(path.dirname(paths.profileFile), { recursive: true });
  const obstacle = path.join(paths.stateRoot, 'obstacle');
  await writeFile(paths.profileFile, 'old profile');
  const transaction = residentInstallTransaction({
    paths,
    platform: 'linux',
    restoreResident: false,
  });
  await transaction.begin([obstacle, paths.profileFile]);
  transaction.beginSwitch();
  await mkdir(obstacle);
  await writeFile(paths.profileFile, 'candidate profile');
  await expect(transaction.recover()).rejects.toThrow(
    'resident-install-rollback-incomplete',
  );
  expect(await readFile(paths.profileFile, 'utf8')).toBe('old profile');
});
