import { expect, test } from 'bun:test';
import { chmod, chown, link, mkdir, readFile, stat, symlink } from 'node:fs/promises';
import path from 'node:path';
import { mkdirExactMode, writeFileExactMode } from 'stitchdevkit';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { requireProcess, runProcessSync } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { protectPm2PrivateState } from '../src/supervisor/pm2-private-state.ts';

const temp = temporaryRoots();
const nativeTest = testRequiring(missingFrom(needs.linux(), needs.root()));

nativeTest(
  'PM2 closes readable dumps before delivery and another account loses access',
  async () => {
    const root = await temp.under('/tmp', 'pm2-private-state-');
    await chmod(root, 0o755);
    const home = path.join(root, 'pm2');
    await mkdirExactMode(home, { mode: 0o755, recursive: false });
    const dump = path.join(home, 'dump.pm2');
    const backup = path.join(home, 'dump.pm2.bak');
    for (const file of [dump, backup])
      await writeFileExactMode(file, 'synthetic-private-value', { mode: 0o644 });
    const readAsOtherAccount = () =>
      runProcessSync(['cat', dump], '/', { uid: 65534, gid: 65534 });
    expect((await readAsOtherAccount()).stdout).toBe('synthetic-private-value');
    await protectPm2PrivateState({ PM2_HOME: home });
    expect((await stat(home)).mode & 0o777).toBe(0o700);
    for (const file of [dump, backup]) {
      expect((await stat(file)).mode & 0o777).toBe(0o600);
      expect(await readFile(file, 'utf8')).toBe('synthetic-private-value');
    }
    const refused = await readAsOtherAccount();
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stdout).toBe('');
    expect(refused.stderr).toContain('Permission denied');
  },
);

/* Each boundary refuses for its own reason; a stray throw elsewhere would not pass. */
const refusals = {
  'symlink-home': { code: 'ENOTDIR' },
  'foreign-home': { message: 'Private PM2 home must belong to the supervisor account' },
  'symlink-dump': { code: 'ELOOP' },
  'hardlink-dump': {
    message: 'Private PM2 dump must be one regular supervisor-owned file',
  },
  'directory-dump': {
    message: 'Private PM2 dump must be one regular supervisor-owned file',
  },
};
for (const [kind, refusal] of Object.entries(refusals))
  nativeTest(
    `PM2 refuses ${kind} before private delivery without changing a linked target`,
    async () => {
      const root = await temp('pm2-private-boundary-');
      const home = path.join(root, 'pm2');
      const target = path.join(root, 'target');
      await writeFileExactMode(target, 'untouched', { mode: 0o644 });
      if (kind === 'symlink-home') await symlink(root, home);
      else {
        await mkdir(home);
        if (kind === 'foreign-home') await chown(home, 65534, 65534);
        else if (kind === 'symlink-dump')
          await symlink(target, path.join(home, 'dump.pm2'));
        else if (kind === 'hardlink-dump')
          await link(target, path.join(home, 'dump.pm2.bak'));
        else await mkdir(path.join(home, 'dump.pm2'));
      }
      await expect(protectPm2PrivateState({ PM2_HOME: home })).rejects.toMatchObject(
        refusal,
      );
      expect(await readFile(target, 'utf8')).toBe('untouched');
      expect((await stat(target)).mode & 0o777).toBe(0o644);
    },
  );

test.each(['/', '', 'relative-pm2'])(
  'PM2 refuses an unbounded private home %j',
  async (home) => {
    await expect(protectPm2PrivateState({ PM2_HOME: home })).rejects.toThrow(
      'bounded absolute home',
    );
  },
);

for (const name of ['dump.pm2', 'dump.pm2.bak'])
  nativeTest(`PM2 refuses FIFO ${name} within the admission deadline`, async () => {
    const home = await temp('pm2-private-fifo-');
    await requireProcess(['mkfifo', path.join(home, name)], home);
    const probe = `
import {protectPm2PrivateState} from ${JSON.stringify(import.meta.resolve('../src/supervisor/pm2-private-state.ts'))};
try { await protectPm2PrivateState({PM2_HOME:${JSON.stringify(home)}}); throw new Error('FIFO accepted'); }
catch (error) { if (!(error instanceof Error) || !error.message.includes('regular supervisor-owned file')) throw error; console.log('fifo-refused'); }
`;
    expect(
      await requireProcess([process.execPath, '-e', probe], home, { timeoutMs: 3000 }),
    ).toBe('fifo-refused');
  });
