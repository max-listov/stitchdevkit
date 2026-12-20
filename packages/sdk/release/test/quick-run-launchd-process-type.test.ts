import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { CommandOutcome } from '../../src/command.ts';
import { parsePlistDict } from '../src/desktop/plist.ts';
import {
  createDefaultDevStandHostDriver,
  type DevStandHostDriver,
} from '../src/dev-stand/host-driver.ts';
import { runQuickRunCli } from '../src/quick-run/cli.ts';
import { renderQuickRunHelpText } from '../src/quick-run/cli-format.ts';
import {
  assertQuickRunProcessType,
  type QuickRunProcessType,
  QuickRunProcessTypeSchema,
  QuickRunRefusal,
  type QuickRunRefusalCode,
} from '../src/quick-run/contract.ts';
import { exportQuickRun } from '../src/quick-run/export.ts';
import { restartQuickRun, startQuickRun } from '../src/quick-run/lifecycle.ts';
import { listQuickRuns, statusQuickRun } from '../src/quick-run/observe.ts';
import { LAUNCHCTL_NO_SUCH_SERVICE } from '../src/supervisor/launchd-managed-agent.ts';
import { parseLaunchdQuickRunOwnership } from '../src/supervisor/launchd-managed-ownership.ts';
import { quickRunLaunchdPlistFilename } from '../src/supervisor/launchd-managed-plist.ts';
import {
  directLaunchdPlist,
  fixtureLaunchdLauncher,
} from './fixtures/direct-launchd-plist.ts';

const tempRoot = temporaryRoots();
const VALID_TYPES: readonly QuickRunProcessType[] = [
  'Background',
  'Standard',
  'Adaptive',
  'Interactive',
];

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

async function expectRefusal(fn: () => Promise<unknown>, code: QuickRunRefusalCode) {
  try {
    await fn();
  } catch (error) {
    expect(error).toBeInstanceOf(QuickRunRefusal);
    if (error instanceof QuickRunRefusal) expect(error.code).toBe(code);
    return;
  }
  throw new Error(`expected QuickRunRefusal(${code})`);
}

async function createDarwinHost() {
  const root = await tempRoot.shortRoot('qr-ptype-');
  const homeDir = path.join(root, 'home');
  const projectDir = path.join(root, 'project');
  const agentsDir = path.join(homeDir, 'Library', 'LaunchAgents');
  const logRoot = path.join(homeDir, 'Library', 'Logs', 'stitchdevkit');
  const policyDir = path.join(homeDir, 'Library', 'Application Support', 'stitchdevkit');
  for (const dir of [root, homeDir, projectDir, policyDir]) {
    await mkdir(dir, { recursive: true });
    await chmod(dir, 0o755);
  }
  const botFile = path.join(projectDir, 'worker.ts');
  await writeFile(botFile, 'console.log("ok");\n');
  await chmod(botFile, 0o644);

  const jobs = new Map<string, { plistPath: string; pid: number }>();
  const launchctlCalls: string[][] = [];
  let nextPid = 7000;
  const missing = outcome(LAUNCHCTL_NO_SUCH_SERVICE, '', 'no service');
  const forbid = (tool: string) => async () => {
    throw new Error(`unexpected ${tool} call`);
  };

  const driver: DevStandHostDriver = createDefaultDevStandHostDriver({
    platform: 'darwin',
    homeDir,
    signedLaunchdLauncher: async () => fixtureLaunchdLauncher(homeDir),
    launchdAgentsDir: agentsDir,
    launchdLogRoot: logRoot,
    policyDir,
    stateRoot: path.join(policyDir, 'apps'),
    effectiveUid: () => 501,
    previewIdentity: () => ({ user: 'macos-dev', group: 'staff' }),
    which: (name) => (name === 'bun' ? process.execPath : null),
    lookupPasswd: forbid('getent passwd'),
    lookupGroup: forbid('getent group'),
    runSystemctl: forbid('systemctl'),
    showUnits: forbid('systemctl show'),
    runJournalctlCapture: forbid('journalctl'),
    runJournalctlFollow: forbid('journalctl -f'),
    sleep: async () => {},
    readLaunchdProcessMetrics: async () => ({
      memoryCurrentBytes: 16 * 1024 * 1024,
      startedAt: '2026-12-17T18:00:00.000Z',
      cpuUsageNSec: 100_000_000,
    }),
    followLogFiles: async () => 0,
    runLaunchctl: async (args) => {
      launchctlCalls.push([...args]);
      const [cmd, target, third] = args;
      if (cmd === 'print' && target === 'gui/501') return outcome(0, 'gui/501 = {\n}\n');
      if (cmd === 'print' && target !== undefined) {
        const job = jobs.get(target);
        if (!job) return missing;
        return outcome(
          0,
          `${target} = {\n\tpath = ${job.plistPath}\n\tstate = running\n\tpid = ${job.pid}\n}\n`,
        );
      }
      if (cmd === 'print-disabled' && target !== undefined) {
        return outcome(0, 'disabled services = {\n}\n');
      }
      if (cmd === 'enable' || cmd === 'disable') return outcome(0);
      if (cmd === 'bootstrap' && target !== undefined && third !== undefined) {
        const label = parsePlistDict(await readFile(third, 'utf8')).get('Label');
        if (label?.kind !== 'string') return outcome(1, '', 'missing Label');
        nextPid += 1;
        jobs.set(`${target}/${label.value}`, { plistPath: third, pid: nextPid });
        return outcome(0);
      }
      if (cmd === 'bootout' && target !== undefined) {
        return jobs.delete(target) ? outcome(0) : missing;
      }
      return outcome(1, '', `unexpected launchctl: ${args.join(' ')}`);
    },
  });

  return { homeDir, projectDir, agentsDir, driver, launchctlCalls };
}

describe('quick-run macOS launchd --process-type', () => {
  test('validates schema values, documents the flag, and rejects invalid inputs', () => {
    expect(renderQuickRunHelpText()).toContain('--process-type');
    for (const value of VALID_TYPES) {
      expect(QuickRunProcessTypeSchema.safeParse(value).success).toBe(true);
      expect(assertQuickRunProcessType(value)).toBe(value);
    }
    for (const bad of ['Realtime', 'interactive', 'background', 'User', '']) {
      expect(QuickRunProcessTypeSchema.safeParse(bad).success).toBe(false);
      expect(() => assertQuickRunProcessType(bad)).toThrow(QuickRunRefusal);
    }
  });

  test('renders ProcessType, reloads via bootout+bootstrap on change, and keeps omitted plists byte-identical', async () => {
    const host = await createDarwinHost();
    const plistPath = path.join(host.agentsDir, quickRunLaunchdPlistFilename('svc'));

    const baseline = await startQuickRun({
      name: 'svc',
      command: ['./worker.ts'],
      cwd: host.projectDir,
      driver: host.driver,
    });
    const baselineXml = await readFile(plistPath, 'utf8');
    expect(parsePlistDict(baselineXml).has('ProcessType')).toBe(false);
    expect(baselineXml).not.toContain('ProcessType');
    expect(parseLaunchdQuickRunOwnership(baselineXml)?.processType).toBeUndefined();
    expect('processType' in baseline.process).toBe(false);

    const statusWithout: string[] = [];
    await runQuickRunCli({
      cwd: host.projectDir,
      args: ['status', 'svc'],
      driver: host.driver,
      write: (line) => statusWithout.push(line),
    });
    expect(statusWithout.join('\n')).not.toContain('processType=');

    const callsBeforeStd = host.launchctlCalls.length;
    const standard = await startQuickRun({
      name: 'svc',
      command: ['./worker.ts'],
      cwd: host.projectDir,
      processType: 'Standard',
      driver: host.driver,
    });
    expect(standard.action).toBe('updated');
    expect(standard.contentSha256).not.toBe(baseline.contentSha256);
    const stdOps = host.launchctlCalls.slice(callsBeforeStd).map((call) => call[0]);
    expect(stdOps).toContain('bootout');
    expect(stdOps).toContain('bootstrap');
    expect(stdOps).not.toContain('kickstart');

    const callsBeforeInteractive = host.launchctlCalls.length;
    const cliOut: string[] = [];
    expect(
      await runQuickRunCli({
        cwd: host.projectDir,
        args: [
          'run',
          '--name',
          'svc',
          '--process-type',
          'Interactive',
          '--json',
          './worker.ts',
        ],
        driver: host.driver,
        write: (line) => cliOut.push(line),
      }),
    ).toBe(0);
    const interactive = JSON.parse(cliOut.join('\n'));
    expect(interactive.action).toBe('updated');
    expect(interactive.contentSha256).not.toBe(standard.contentSha256);
    expect(interactive.process.processType).toBe('Interactive');
    const interactiveOps = host.launchctlCalls
      .slice(callsBeforeInteractive)
      .map((call) => call[0]);
    expect(interactiveOps).toContain('bootout');
    expect(interactiveOps).toContain('bootstrap');
    expect(interactiveOps).not.toContain('kickstart');

    const interactiveXml = await readFile(plistPath, 'utf8');
    expect(parsePlistDict(interactiveXml).get('ProcessType')).toEqual({
      kind: 'string',
      value: 'Interactive',
    });
    expect(parseLaunchdQuickRunOwnership(interactiveXml)?.processType).toBe(
      'Interactive',
    );

    const callsBeforeRepeat = host.launchctlCalls.length;
    const repeated = await startQuickRun({
      name: 'svc',
      command: ['./worker.ts'],
      cwd: host.projectDir,
      processType: 'Interactive',
      driver: host.driver,
    });
    expect(repeated.action).toBe('unchanged');
    expect(
      host.launchctlCalls
        .slice(callsBeforeRepeat)
        .some(
          (call) =>
            call[0] === 'bootout' || call[0] === 'bootstrap' || call[0] === 'kickstart',
        ),
    ).toBe(false);

    expect((await statusQuickRun({ name: 'svc', driver: host.driver })).processType).toBe(
      'Interactive',
    );
    expect((await listQuickRuns({ driver: host.driver }))[0]?.processType).toBe(
      'Interactive',
    );
    const statusWith: string[] = [];
    await runQuickRunCli({
      cwd: host.projectDir,
      args: ['status', 'svc'],
      driver: host.driver,
      write: (line) => statusWith.push(line),
    });
    expect(statusWith.join('\n')).toContain('processType=Interactive');

    const exported = await exportQuickRun({ name: 'svc', driver: host.driver });
    expect(exported.declaration.roles[0]?.processType).toBe('Interactive');
    expect(exported.warnings.some((w) => w.includes('processType'))).toBe(false);
    expect(exported.contents).toContain('processType: "Interactive"');

    // Direct-to-signed migration preserves ProcessType in both plist and ownership metadata
    const direct = directLaunchdPlist(
      interactiveXml,
      'quick-run',
      fixtureLaunchdLauncher(host.homeDir),
    );
    await writeFile(plistPath, direct, { mode: 0o600 });
    await restartQuickRun({ name: 'svc', driver: host.driver });
    const migratedXml = await readFile(plistPath, 'utf8');
    expect(migratedXml).toBe(interactiveXml);

    // Removing --process-type restores exact baseline bytes and SHA
    const cleared = await startQuickRun({
      name: 'svc',
      command: ['./worker.ts'],
      cwd: host.projectDir,
      driver: host.driver,
    });
    expect(cleared.action).toBe('updated');
    expect(cleared.contentSha256).toBe(baseline.contentSha256);
    expect(await readFile(plistPath, 'utf8')).toBe(baselineXml);
  });

  test('reads legacy plists without processType and rejects invalid marker values and non-macOS hosts', async () => {
    const host = await createDarwinHost();
    const plistPath = path.join(host.agentsDir, quickRunLaunchdPlistFilename('legacy'));
    await startQuickRun({
      name: 'legacy',
      command: ['./worker.ts'],
      cwd: host.projectDir,
      processType: 'Adaptive',
      driver: host.driver,
    });
    const xml = await readFile(plistPath, 'utf8');
    const match = /<!-- stitchdevkit-quick-run:v1:([A-Za-z0-9+/=]+) -->/u.exec(xml);
    expect(match?.[1]).toBeDefined();
    if (match?.[1]) {
      const payload = JSON.parse(Buffer.from(match[1], 'base64').toString('utf8'));
      const stripped = { ...payload };
      delete stripped.processType;
      const legacyXml = xml.replace(
        match[0],
        `<!-- stitchdevkit-quick-run:v1:${Buffer.from(JSON.stringify(stripped), 'utf8').toString('base64')} -->`,
      );
      expect(parseLaunchdQuickRunOwnership(legacyXml)?.processType).toBeUndefined();

      const invalid = { ...payload, processType: 'Bogus' };
      const invalidXml = xml.replace(
        match[0],
        `<!-- stitchdevkit-quick-run:v1:${Buffer.from(JSON.stringify(invalid), 'utf8').toString('base64')} -->`,
      );
      expect(parseLaunchdQuickRunOwnership(invalidXml)).toBeNull();
    }

    await expectRefusal(
      () =>
        runQuickRunCli({
          cwd: host.projectDir,
          args: ['run', '--name', 'bad', '--process-type', 'Realtime', './worker.ts'],
          driver: host.driver,
          write: () => {},
        }),
      'quick-run-args-invalid',
    );

    const linuxDriver = createDefaultDevStandHostDriver({
      platform: 'linux',
      effectiveUid: () => 1000,
    });
    await expectRefusal(
      () =>
        startQuickRun({
          name: 'linux-svc',
          command: ['./worker.ts'],
          cwd: host.projectDir,
          processType: 'Interactive',
          driver: linuxDriver,
        }),
      'quick-run-args-invalid',
    );

    const winDriver = createDefaultDevStandHostDriver({ platform: 'win32' });
    await expectRefusal(
      () =>
        startQuickRun({
          name: 'win-svc',
          command: ['./worker.ts'],
          cwd: host.projectDir,
          processType: 'Interactive',
          driver: winDriver,
        }),
      'quick-run-linux-required',
    );
  });
});
