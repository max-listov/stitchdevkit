import { describe, expect, test } from 'bun:test';
import {
  appendFile,
  link,
  mkdir,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runStageCommand, STAGE_OUTPUT_MAX_BYTES } from '../src/engine/command.ts';
import type { HostAppsLogSlice } from '../src/host-apps/contract-events.ts';
import { readHostAppsFileLog } from '../src/host-apps/log-file-reader.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import { pm2OperatorFixture } from './fixtures/pm2-scoped-capture.ts';

/* Non-Latin samples are built from code points, so this file itself speaks English. */
const ZHE = String.fromCodePoint(0x0416);
const HAN = String.fromCodePoint(0x754c);

const tempRoot = temporaryRoots();
function accepted(slice: HostAppsLogSlice) {
  if (slice.status !== 'ok')
    throw new Error(`Expected owned log slice, received ${JSON.stringify(slice)}`);
  return slice;
}
async function fixture() {
  const root = await tempRoot('apps-pm2-native-log-');
  const logRoot = path.join(root, 'logs');
  const stateRoot = path.join(root, 'state');
  await mkdir(logRoot);
  await mkdir(stateRoot);
  const stdout = path.join(logRoot, 'out.log');
  const stderr = path.join(logRoot, 'error.log');
  await writeFile(stdout, 'out A\nout A\n');
  await writeFile(stderr, 'err A\n');
  let current = {
    name: 'fixture-app',
    pm_id: 3,
    pid: 3000,
    monit: {},
    pm2_env: {
      status: 'online',
      restart_time: 0,
      pm_uptime: 1000,
      pm_out_log_path: stdout,
      pm_err_log_path: stderr,
      DEVKIT_RELEASE_SHA: 'a'.repeat(40),
      DEVKIT_RELEASE_ROOT: '/owned/fixture/releases/a',
    },
  };
  let time = new Date('2026-10-02T15:00:00.000Z');
  let managerReads = 0;
  let plainLogReads = 0;
  let fenceChange = false;
  const operator = pm2OperatorFixture({
    profile: HostAppsProfileSchema.parse({
      schema: 'host-apps-profile/v1',
      mode: 'pm2',
      nodeId: 'FIXTURE',
      environment: 'development',
      stateRoot,
    }),
    now: () => time,
    capture: async (input) => {
      if (input.args[0] !== 'jlist') {
        plainLogReads++;
        return { exitCode: 1, stdout: '', stderr: 'Unexpected process operation' };
      }
      managerReads++;
      if (fenceChange && managerReads % 2 === 0)
        current = { ...current, pid: current.pid + 1 };
      return { exitCode: 0, stdout: JSON.stringify([current]), stderr: '' };
    },
  });
  return {
    root,
    stateRoot,
    stdout,
    stderr,
    operator,
    process: () => current,
    change: (process: typeof current) => {
      current = process;
    },
    expire: () => {
      time = new Date(time.getTime() + 16 * 60 * 1000);
    },
    changeDuringRead: () => {
      fenceChange = true;
      managerReads = 0;
    },
    plainLogReads: () => plainLogReads,
  };
}
describe('owning PM2 file log cursors', () => {
  test('a declared FIFO is refused promptly without blocking the shared reader or its cleanup', async () => {
    const f = await fixture();
    const fifo = path.join(f.root, 'pipe.log');
    const created = await runStageCommand({
      command: '/usr/bin/mkfifo',
      args: [fifo],
      cwd: f.root,
      timeoutMs: 2_000,
      pathPolicy: 'bounded-system',
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
    });
    expect(created.exitCode).toBe(0);
    const source = path.resolve(import.meta.dir, '../src/host-apps/log-file-reader.ts');
    const script = path.join(f.root, 'read.ts');
    await writeFile(
      script,
      `import { readHostAppsFileLog } from ${JSON.stringify(source)};\nconst signal = AbortSignal.timeout(100);\nconsole.log(JSON.stringify(await readHostAppsFileLog({ root: ${JSON.stringify(f.root)}, relativePath: 'pipe.log', lines: 10, options: { signal, timeoutMs: 100 } })));\n`,
    );
    const result = await runStageCommand({
      command: process.execPath,
      args: [script],
      cwd: f.root,
      timeoutMs: 2_000,
      pathPolicy: 'bounded-system',
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
    });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ status: 'unavailable' });
    const regular = await readHostAppsFileLog({
      root: path.dirname(f.stdout),
      relativePath: path.basename(f.stdout),
      lines: 10,
      options: { signal: AbortSignal.timeout(100), timeoutMs: 100 },
    });
    expect(regular).toMatchObject({ status: 'ok', lines: ['out A', 'out A'] });
  });
  test('large files and append floods stay bounded while preserving complete records', async () => {
    const f = await fixture();
    await writeFile(f.stdout, `${HAN.repeat(200)}\n`.repeat(2000));
    const initial = accepted(await f.operator.logSlice('fixture-app', 1000));
    expect(initial.lines.length).toBeLessThanOrEqual(1000);
    expect(initial.byteLength).toBeLessThanOrEqual(1_048_576);
    expect(initial.lines.every((line) => !line.includes('�'))).toBe(true);
    await appendFile(f.stdout, `${'🙂'.repeat(200)}\n`.repeat(2000));
    const next = accepted(await f.operator.logSlice('fixture-app', 1000, initial.cursor));
    expect(next.lines.length).toBeLessThanOrEqual(1000);
    expect(next.byteLength).toBeLessThanOrEqual(1_048_576);
    expect(next.lines.every((line) => !line.includes('�'))).toBe(true);
  });
  test('both streams append complete lines once and preserve partial UTF8 lines', async () => {
    const f = await fixture();
    const first = accepted(await f.operator.logSlice('fixture-app', 10));
    expect(first.lines).toEqual(['[stdout] out A', '[stdout] out A', '[stderr] err A']);
    await appendFile(f.stdout, ZHE);
    const unchanged = accepted(
      await f.operator.logSlice('fixture-app', 10, first.cursor),
    );
    expect(unchanged.lines).toEqual([]);
    await appendFile(f.stdout, `${HAN}🙂\n\n`);
    await appendFile(f.stderr, 'err B\n');
    const next = accepted(await f.operator.logSlice('fixture-app', 10, unchanged.cursor));
    expect(next.lines).toEqual([
      `[stdout] ${ZHE}${HAN}🙂`,
      '[stdout] ',
      '[stderr] err B',
    ]);
    expect(
      accepted(await f.operator.logSlice('fixture-app', 10, next.cursor)).lines,
    ).toEqual([]);
    expect(f.plainLogReads()).toBe(0);
  });
  test('rotation and truncation cannot silently join histories, including truncate/regrow', async () => {
    const f = await fixture();
    const initial = accepted(await f.operator.logSlice('fixture-app', 10));
    await rename(f.stdout, `${f.stdout}.1`);
    await writeFile(f.stdout, 'new generation\n');
    expect(await f.operator.logSlice('fixture-app', 10, initial.cursor)).toMatchObject({
      status: 'gap',
      reason: 'source-rotated',
    });
    const rotated = accepted(await f.operator.logSlice('fixture-app', 10));
    await writeFile(f.stdout, 'x\n');
    expect(await f.operator.logSlice('fixture-app', 10, rotated.cursor)).toMatchObject({
      status: 'gap',
      reason: 'source-truncated',
    });
    const short = accepted(await f.operator.logSlice('fixture-app', 10));
    await writeFile(f.stdout, 'replacement longer than original\n');
    expect(await f.operator.logSlice('fixture-app', 10, short.cursor)).toMatchObject({
      status: 'gap',
      reason: 'source-truncated',
    });
  });
  test('opaque cursor is exact to target, release, instance and declaration and expires', async () => {
    const f = await fixture();
    const initial = accepted(await f.operator.logSlice('fixture-app', 10));
    const original = f.process();
    f.change({ ...original, name: 'another-app' });
    expect(await f.operator.logSlice('another-app', 10, initial.cursor)).toMatchObject({
      status: 'gap',
      reason: 'identity-changed',
    });
    f.change({ ...original, pid: original.pid + 1 });
    expect(await f.operator.logSlice('fixture-app', 10, initial.cursor)).toMatchObject({
      status: 'gap',
      reason: 'source-changed',
    });
    f.change({
      ...original,
      pm2_env: { ...original.pm2_env, DEVKIT_RELEASE_SHA: 'b'.repeat(40) },
    });
    expect(await f.operator.logSlice('fixture-app', 10, initial.cursor)).toMatchObject({
      status: 'gap',
      reason: 'identity-changed',
    });
    f.change({
      ...original,
      pm2_env: { ...original.pm2_env, pm_err_log_path: f.stdout },
    });
    expect(await f.operator.logSlice('fixture-app', 10, initial.cursor)).toMatchObject({
      status: 'gap',
      reason: 'source-changed',
    });
    f.change(original);
    f.expire();
    expect(await f.operator.logSlice('fixture-app', 10, initial.cursor)).toMatchObject({
      status: 'expired',
    });
  });
  test('manager replacement during source read refuses publication', async () => {
    const f = await fixture();
    f.changeDuringRead();
    expect(await f.operator.logSlice('fixture-app', 10)).toMatchObject({
      status: 'gap',
      reason: 'source-changed',
    });
    expect(f.plainLogReads()).toBe(0);
  });
  test('bounded slices retain cursor backlog and serve both streams for a one-line budget', async () => {
    const f = await fixture();
    let cursor = accepted(await f.operator.logSlice('fixture-app', 1)).cursor;
    await appendFile(f.stdout, 'out B\nout C\n');
    await appendFile(f.stderr, 'err B\nerr C\n');
    const values: string[] = [];
    for (let index = 0; index < 5; index++) {
      const slice = accepted(await f.operator.logSlice('fixture-app', 1, cursor));
      expect(slice.lines.length).toBeLessThanOrEqual(1);
      values.push(...slice.lines);
      cursor = slice.cursor;
    }
    expect(values.sort()).toEqual([
      '[stderr] err B',
      '[stderr] err C',
      '[stdout] out B',
      '[stdout] out C',
    ]);
  });
  test('cursor storage and declared logs refuse symlinks and multiple links', async () => {
    const f = await fixture();
    const initial = accepted(await f.operator.logSlice('fixture-app', 10));
    const cursorFile = path.join(f.stateRoot, 'log-cursors', `${initial.cursor}.json`);
    await link(cursorFile, path.join(f.root, 'cursor-hardlink.json'));
    expect(await f.operator.logSlice('fixture-app', 10, initial.cursor)).toMatchObject({
      status: 'unavailable',
      reason: 'cursor-unavailable',
    });
    await rm(cursorFile);
    await symlink(path.join(f.root, 'cursor-hardlink.json'), cursorFile);
    expect(await f.operator.logSlice('fixture-app', 10, initial.cursor)).toMatchObject({
      status: 'unavailable',
      reason: 'cursor-unavailable',
    });
    await rename(f.stdout, `${f.stdout}.real`);
    await symlink(`${f.stdout}.real`, f.stdout);
    expect(await f.operator.logSlice('fixture-app', 10)).toMatchObject({
      status: 'unavailable',
      reason: 'source-unavailable',
    });
  });
  test('cursor directory and declared log root symlinks cannot redirect the owner', async () => {
    const f = await fixture();
    const initial = accepted(await f.operator.logSlice('fixture-app', 10));
    const cursorRoot = path.join(f.stateRoot, 'log-cursors');
    await rename(cursorRoot, `${cursorRoot}.real`);
    await symlink(`${cursorRoot}.real`, cursorRoot);
    expect(await f.operator.logSlice('fixture-app', 10, initial.cursor)).toMatchObject({
      status: 'unavailable',
      reason: 'cursor-unavailable',
    });
    const logRoot = path.dirname(f.stdout);
    await rename(logRoot, `${logRoot}.real`);
    await symlink(`${logRoot}.real`, logRoot);
    expect(await f.operator.logSlice('fixture-app', 10)).toMatchObject({
      status: 'unavailable',
      reason: 'source-unavailable',
    });
  });
});
