import { describe, expect, test } from 'bun:test';
import {
  chmod,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { CommandOutcome } from '../../src/command.ts';
import { kernelFlock } from '../../src/kernel-flock.ts';
import { PROCESS_NAMES_PLACE } from '../../src/process-names.ts';
import { parsePlistDict } from '../src/desktop/plist.ts';
import { createDefaultDevStandHostDriver } from '../src/dev-stand/host-driver.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { runNodeLogRotate } from '../src/node/release/log-rotate-cli.ts';
import { holdNodeSurface } from '../src/node/update/hold.ts';
import { runNodeUpdate } from '../src/node/update/update.ts';
import {
  deleteQuickRun,
  restartQuickRun,
  startQuickRun,
} from '../src/quick-run/lifecycle.ts';
import { logsQuickRun } from '../src/quick-run/logs.ts';
import {
  LAUNCHD_PROCESS_LOG_KEPT_BYTES,
  LAUNCHD_PROCESS_LOG_MAX_BYTES,
  removeLaunchdProcessLogs,
  rotateLaunchdLogFile,
  rotateLaunchdProcessLogs,
} from '../src/supervisor/launchd-log-rotation.ts';
import {
  LAUNCHCTL_NO_SUCH_SERVICE,
  LaunchdAgentRefusal,
} from '../src/supervisor/launchd-managed-agent.ts';
import { readLaunchdLogTail } from '../src/supervisor/launchd-managed-inspect.ts';
import { fixtureLaunchdLauncher } from './fixtures/direct-launchd-plist.ts';

const tempRoot = temporaryRoots();
const line = (index: number) => `event-${String(index).padStart(5, '0')}: payload-line\n`;

function outcome(exitCode: number, stdout = '', stderr = ''): CommandOutcome {
  const enc = new TextEncoder();
  return {
    exitCode,
    signal: null,
    descendantsStopped: false,
    stdout: enc.encode(stdout),
    stderr: enc.encode(stderr),
  };
}

describe('launchd in-place log rotation', () => {
  test('returns absent or within without mutating files, and rejects invalid limits', async () => {
    const dir = await tempRoot.shortRoot('ld-rot-');
    const file = path.join(dir, 'svc.log');
    expect(
      await rotateLaunchdLogFile(file, { maxBytes: 1024, keptBytes: 256, maxBackups: 2 }),
    ).toEqual({
      status: 'absent',
      file,
    });
    expect(await Bun.file(file).exists()).toBe(false);

    await writeFile(file, line(1).repeat(10));
    const before = await readFile(file, 'utf8');
    expect(
      await rotateLaunchdLogFile(file, { maxBytes: 1024, keptBytes: 256, maxBackups: 2 }),
    ).toEqual({
      status: 'within',
      file,
      bytes: before.length,
    });
    expect(await readFile(file, 'utf8')).toBe(before);

    await expect(
      rotateLaunchdLogFile(file, { maxBytes: 1024, keptBytes: 1024, maxBackups: 1 }),
    ).rejects.toThrow('keptBytes');
  });

  test('rotates in place keeping inode, 0600 backup, zero loss/duplication, and O_APPEND continuity', async () => {
    const dir = await tempRoot.shortRoot('ld-rot-');
    const file = path.join(dir, 'svc.log');
    const initial = Array.from({ length: 100 }, (_, i) => line(i)).join('');
    await writeFile(file, initial);
    const inodeBefore = (await stat(file)).ino;

    const held = await open(file, 'a');
    try {
      const result = await rotateLaunchdLogFile(file, {
        maxBytes: 2400,
        keptBytes: 512,
        maxBackups: 3,
      });
      expect(result.status).toBe('rotated');
      if (result.status !== 'rotated') return;
      expect(result.backups).toBe(1);
      expect(result.keptBytes).toBeLessThanOrEqual(512);
      expect((await stat(file)).ino).toBe(inodeBefore);
      expect((await stat(`${file}.1`)).mode & 0o777).toBe(0o600);

      const archived = await readFile(`${file}.1`, 'utf8');
      const active = await readFile(file, 'utf8');
      expect(active.startsWith('event-')).toBe(true);
      expect(archived + active).toBe(initial);

      await held.write(line(200));
      expect(await readFile(file, 'utf8')).toBe(active + line(200));
    } finally {
      await held.close();
    }
  });

  test('caps oversized pre-existing log archives on a newline boundary and enforces maxBackups', async () => {
    const dir = await tempRoot.shortRoot('ld-rot-');
    const file = path.join(dir, 'huge.log');
    const huge = Array.from({ length: 500 }, (_, i) => line(i)).join('');
    await writeFile(file, huge);

    const first = await rotateLaunchdLogFile(file, {
      maxBytes: 2048,
      keptBytes: 256,
      maxBackups: 2,
    });
    expect(first.status).toBe('rotated');
    const backup1 = await readFile(`${file}.1`, 'utf8');
    const active1 = await readFile(file, 'utf8');
    expect(backup1.length).toBeLessThanOrEqual(2048);
    expect(backup1.startsWith('event-')).toBe(true);
    expect(active1.length).toBeLessThanOrEqual(256);
    expect(huge.endsWith(backup1 + active1)).toBe(true);

    // Second and third rotations shift .1 -> .2 and evict .3
    await writeFile(file, Array.from({ length: 120 }, (_, i) => `r2-${i}\n`).join(''));
    await rotateLaunchdLogFile(file, { maxBytes: 512, keptBytes: 64, maxBackups: 2 });
    const afterSecond1 = await readFile(`${file}.1`, 'utf8');
    expect(await readFile(`${file}.2`, 'utf8')).toBe(backup1);
    expect(await Bun.file(`${file}.3`).exists()).toBe(false);

    await writeFile(file, Array.from({ length: 120 }, (_, i) => `r3-${i}\n`).join(''));
    const third = await rotateLaunchdLogFile(file, {
      maxBytes: 512,
      keptBytes: 64,
      maxBackups: 2,
    });
    expect(third).toMatchObject({ status: 'rotated', backups: 2 });
    expect(await readFile(`${file}.2`, 'utf8')).toBe(afterSecond1);
    expect(await Bun.file(`${file}.3`).exists()).toBe(false);

    // Stale regular .rotating staging file from a crashed run is cleared safely
    await writeFile(`${file}.rotating`, 'partial-stale');
    await writeFile(file, Array.from({ length: 120 }, (_, i) => `r4-${i}\n`).join(''));
    expect(
      (await rotateLaunchdLogFile(file, { maxBytes: 512, keptBytes: 64, maxBackups: 2 }))
        .status,
    ).toBe('rotated');
    expect(await Bun.file(`${file}.rotating`).exists()).toBe(false);
  });

  test('skips symlinks and hardlinks, honors flock contention, and refuses non-regular backups', async () => {
    const dir = await tempRoot.shortRoot('ld-safe-');
    const limits = { maxBytes: 128, keptBytes: 32, maxBackups: 2 };
    const outside = path.join(dir, 'outside.txt');
    const outsideText = 'secret-outside\n'.repeat(30);
    await writeFile(outside, outsideText);

    const sym = path.join(dir, 'sym.log');
    await symlink(outside, sym);
    expect(await rotateLaunchdLogFile(sym, limits)).toEqual({
      status: 'skipped',
      file: sym,
      reason: 'symlink',
    });
    expect(await readFile(outside, 'utf8')).toBe(outsideText);

    const hard = path.join(dir, 'hard.log');
    await writeFile(hard, 'x\n'.repeat(200));
    await link(hard, path.join(dir, 'hard-alias.log'));
    expect(await rotateLaunchdLogFile(hard, limits)).toEqual({
      status: 'skipped',
      file: hard,
      reason: 'hardlinked',
    });

    const badBackup = path.join(dir, 'bad-backup.log');
    const badText = 'line\n'.repeat(100);
    await writeFile(badBackup, badText);
    await symlink(outside, `${badBackup}.1`);
    expect((await rotateLaunchdLogFile(badBackup, limits)).status).toBe('failed');
    expect(await readFile(badBackup, 'utf8')).toBe(badText);
    expect(await readFile(outside, 'utf8')).toBe(outsideText);
    expect(await Bun.file(`${badBackup}.rotating`).exists()).toBe(false);

    const badStage = path.join(dir, 'bad-stage.log');
    await writeFile(badStage, badText);
    await symlink(outside, `${badStage}.rotating`);
    expect((await rotateLaunchdLogFile(badStage, limits)).status).toBe('failed');
    expect(await readFile(outside, 'utf8')).toBe(outsideText);

    const busy = path.join(dir, 'busy.log');
    await writeFile(busy, badText);
    const holder = await open(busy, 'r+');
    const flock = await kernelFlock();
    expect(flock.tryLock(holder.fd, 'exclusive')).toBe(true);
    try {
      expect(await rotateLaunchdLogFile(busy, limits)).toEqual({
        status: 'busy',
        file: busy,
      });
      expect(await readFile(busy, 'utf8')).toBe(badText);
    } finally {
      flock.unlock(holder.fd);
      await holder.close();
    }
  });

  test('readLaunchdLogTail stitches across backups within maxBytes and stops on symlinked backups', async () => {
    const dir = await tempRoot.shortRoot('ld-tail-');
    const log = path.join(dir, 'app.log');
    await writeFile(`${log}.2`, 'l1\nl2\n');
    await writeFile(`${log}.1`, 'l3\nl4\n');
    await writeFile(log, 'l5\n');
    expect(await readLaunchdLogTail(log, 4)).toBe('l2\nl3\nl4\nl5\n');
    expect(await readLaunchdLogTail(log, 1)).toBe('l5\n');

    // Empty active file falls back cleanly to .1
    await writeFile(log, '');
    expect(await readLaunchdLogTail(log, 2)).toBe('l3\nl4\n');

    // Active file exceeding maxBytes does not read past its budget into .1
    await writeFile(log, 'long-a\nlong-b\nlong-c\n');
    expect(await readLaunchdLogTail(log, 10, 14)).toBe('long-c\n');

    // Symlinked backup stops backfill without throwing
    const target = path.join(dir, 'secret.txt');
    await writeFile(target, 'nope\n');
    const log2 = path.join(dir, 'safe.log');
    await writeFile(log2, 'fresh\n');
    await symlink(target, `${log2}.1`);
    expect(await readLaunchdLogTail(log2, 5)).toBe('fresh\n');

    // Symlinked active log still refuses
    const symActive = path.join(dir, 'link.log');
    await symlink(target, symActive);
    await expect(readLaunchdLogTail(symActive, 5)).rejects.toThrow(LaunchdAgentRefusal);

    // Absent active log returns '' even if stale .1 sits around
    const absent = path.join(dir, 'missing.log');
    await writeFile(`${absent}.1`, 'stale\n');
    expect(await readLaunchdLogTail(absent, 5)).toBe('');
  });

  test('rotateLaunchdProcessLogs and removeLaunchdProcessLogs only touch matching regular files', async () => {
    const dir = await tempRoot.shortRoot('ld-dir-');
    const alpha = path.join(dir, 'alpha.log');
    const other = path.join(dir, 'alpha-other.log');
    await writeFile(alpha, 'a\n'.repeat(200));
    await writeFile(`${alpha}.1`, 'old-backup\n'.repeat(50));
    await writeFile(other, 'keep\n');
    await writeFile(path.join(dir, 'notes.txt'), 't\n'.repeat(200));
    await writeFile(`${alpha}.rotating`, 'tmp');

    const outcomes = await rotateLaunchdProcessLogs(dir, {
      maxBytes: 100,
      keptBytes: 20,
      maxBackups: 3,
    });
    expect(outcomes.map((o) => path.basename(o.file))).toEqual([
      'alpha-other.log',
      'alpha.log',
    ]);
    expect(outcomes.find((o) => o.file === alpha)?.status).toBe('rotated');

    const outside = path.join(dir, 'keep-target.txt');
    await writeFile(outside, 'keep');
    await symlink(outside, `${alpha}.9`);
    await removeLaunchdProcessLogs(alpha);
    expect(await Bun.file(alpha).exists()).toBe(false);
    expect(await Bun.file(`${alpha}.1`).exists()).toBe(false);
    expect(await Bun.file(`${alpha}.2`).exists()).toBe(false);
    expect(await Bun.file(`${alpha}.rotating`).exists()).toBe(false);
    expect((await lstat(`${alpha}.9`)).isSymbolicLink()).toBe(true);
    expect(await readFile(other, 'utf8')).toBe('keep\n');
  });

  test('integrates with runNodeUpdate (apply only, including held), runNodeLogRotate, and quick-run lifecycle', async () => {
    const root = await tempRoot.shortRoot('ld-int-');
    const where = {
      targetRoot: path.join(root, 'target'),
      homeDirectory: '/Users/operator',
      platform: 'darwin',
    } satisfies Parameters<typeof hostAppsPlatformPaths>[0];
    const paths = hostAppsPlatformPaths(where);
    const processDir = path.join(paths.residentLogRoot ?? '', 'process');
    await mkdir(processDir, { recursive: true });
    await mkdir(paths.stateRoot, { recursive: true });
    await holdNodeSurface({
      stateRoot: paths.stateRoot,
      reason: 'dev-build',
      version: null,
    });

    const oversized = `${'0123456789abcdef\n'.repeat(Math.ceil((LAUNCHD_PROCESS_LOG_MAX_BYTES + 1024) / 17))}tail-marker\n`;
    const workerLog = path.join(processDir, 'worker.log');
    await writeFile(workerLog, oversized);

    // mode: 'check' does not rotate process logs
    const checked = await runNodeUpdate({ request: { mode: 'check' }, ...where });
    expect(checked.status).toBe('held');
    expect((await stat(workerLog)).size).toBe(oversized.length);

    // mode: 'apply' rotates even while held; a broken sibling backup calls onError without failing the update
    const brokenLog = path.join(processDir, 'broken.log');
    await writeFile(brokenLog, oversized);
    const target = path.join(root, 'outside.txt');
    await writeFile(target, 'safe');
    await symlink(target, `${brokenLog}.1`);
    const errors: unknown[] = [];
    const applied = await runNodeUpdate({
      request: { mode: 'apply' },
      ...where,
      onError: (err) => errors.push(err),
    });
    expect(applied.status).toBe('held');
    expect((await stat(workerLog)).size).toBeLessThanOrEqual(
      LAUNCHD_PROCESS_LOG_KEPT_BYTES,
    );
    expect(await readFile(workerLog, 'utf8')).toContain('tail-marker\n');
    expect((await stat(`${workerLog}.1`)).size).toBeLessThanOrEqual(
      LAUNCHD_PROCESS_LOG_MAX_BYTES,
    );
    expect(errors.length).toBeGreaterThanOrEqual(1);

    // runNodeLogRotate on a launchd profile rotates process logs and prints JSON
    const profileFile = path.join(root, 'profile.json');
    const cliLogDir = path.join(root, 'cli-logs', 'logs', 'process');
    await mkdir(cliLogDir, { recursive: true });
    const cliLog = path.join(cliLogDir, 'daemon.log');
    await writeFile(cliLog, oversized);
    await writeFile(
      profileFile,
      JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'launchd',
        nodeId: 'mac-node',
        environment: 'dev',
        stateRoot: path.join(root, 'cli-logs', 'state'),
      }),
    );
    const printed: string[] = [];
    expect(
      await runNodeLogRotate({
        args: [],
        profileFile,
        write: (value) => printed.push(value),
      }),
    ).toBe(0);
    expect(JSON.parse(printed[0] ?? '')).toMatchObject({
      schema: 'node-log-rotation/v1',
      status: 'checked',
      sources: [],
      processLogs: [{ status: 'rotated', file: cliLog, backups: 1 }],
    });

    // quick-run start/restart rotate oversized logs and delete cleans up log + backups
    const homeDir = path.join(root, 'home');
    const projectDir = path.join(root, 'project');
    const agentsDir = path.join(homeDir, 'Library', 'LaunchAgents');
    const logRoot = path.join(homeDir, 'Library', 'Logs', 'stitchdevkit');
    for (const dir of [root, homeDir, projectDir, path.join(logRoot, 'process')]) {
      await mkdir(dir, { recursive: true });
      await chmod(dir, 0o755);
    }
    await writeFile(path.join(projectDir, 'app.ts'), 'console.log(1);\n');
    await chmod(path.join(projectDir, 'app.ts'), 0o644);
    const appLog = path.join(logRoot, 'process', 'app.log');
    await writeFile(appLog, oversized);

    const jobs = new Map<string, string>();
    const missing = outcome(LAUNCHCTL_NO_SUCH_SERVICE, '', 'no service');
    const driver = createDefaultDevStandHostDriver({
      platform: 'darwin',
      homeDir,
      signedLaunchdLauncher: async () => fixtureLaunchdLauncher(homeDir),
      launchdAgentsDir: agentsDir,
      launchdLogRoot: logRoot,
      policyDir: path.join(root, 'policy'),
      stateRoot: path.join(root, 'state'),
      effectiveUid: () => 501,
      previewIdentity: () => ({ user: 'macos-dev', group: 'staff' }),
      which: (name) => (name === 'bun' ? process.execPath : null),
      sleep: async () => {},
      readLaunchdProcessMetrics: async () => ({
        memoryCurrentBytes: null,
        startedAt: null,
        cpuUsageNSec: null,
      }),
      followLogFiles: async () => 0,
      runLaunchctl: async (args) => {
        const [cmd, t, third] = args;
        if (cmd === 'print' && t === 'gui/501') return outcome(0, 'gui/501 = {\n}\n');
        if (cmd === 'print' && t) {
          const p = jobs.get(t);
          return p
            ? outcome(0, `${t} = {\n\tpath = ${p}\n\tstate = running\n\tpid = 99\n}\n`)
            : missing;
        }
        if (cmd === 'print-disabled' && t) {
          return outcome(0, 'disabled services = {\n}\n');
        }
        if (cmd === 'enable' || cmd === 'disable' || cmd === 'kickstart') {
          return outcome(0);
        }
        if (cmd === 'bootstrap' && t && third) {
          const label = parsePlistDict(await readFile(third, 'utf8')).get('Label');
          if (label?.kind === 'string') jobs.set(`${t}/${label.value}`, third);
          return outcome(0);
        }
        if (cmd === 'bootout' && t) {
          jobs.delete(t);
          return outcome(0);
        }
        return outcome(1, '', `unexpected ${args.join(' ')}`);
      },
    });

    await startQuickRun({ name: 'app', command: ['./app.ts'], cwd: projectDir, driver });
    expect((await stat(appLog)).size).toBeLessThanOrEqual(LAUNCHD_PROCESS_LOG_KEPT_BYTES);
    expect((await logsQuickRun({ name: 'app', lines: 1, driver })).output).toBe(
      'tail-marker\n',
    );

    await writeFile(appLog, `${oversized}after-restart\n`);
    await restartQuickRun({ name: 'app', driver });
    expect((await stat(appLog)).size).toBeLessThanOrEqual(LAUNCHD_PROCESS_LOG_KEPT_BYTES);
    expect(await Bun.file(`${appLog}.2`).exists()).toBe(true);

    const names = path.join(driver.homeDir, PROCESS_NAMES_PLACE);
    for (const label of [
      'com.stitchdevkit.process.app',
      'com.stitchdevkit.process.other',
    ])
      await mkdir(path.join(names, label, 'bun'), { recursive: true });
    await deleteQuickRun({ name: 'app', driver });
    expect(await readdir(names)).toEqual(['com.stitchdevkit.process.other']);
    expect(await Bun.file(appLog).exists()).toBe(false);
    expect(await Bun.file(`${appLog}.1`).exists()).toBe(false);
    expect(await Bun.file(`${appLog}.2`).exists()).toBe(false);
  });
});
