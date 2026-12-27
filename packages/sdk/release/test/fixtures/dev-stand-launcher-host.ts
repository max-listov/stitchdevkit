import { expect } from 'bun:test';
import { chmod, mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';
import type { CommandOutcome } from '../../../src/command.ts';
import {
  type DevStandDeclarationInput,
  type DevStandRefusalCode,
  DevStandRunnerRefusal,
  defineDevStand,
} from '../../src/dev-stand/contract.ts';
import {
  createDefaultDevStandHostDriver,
  type DevStandHostDriver,
  type DevStandSystemdUnitSnapshot,
} from '../../src/dev-stand/host-driver.ts';

const tempRoot = temporaryRoots();

/** The ports the stands of these tests are asked for their readiness on. */
const STAND_PORTS = [3000, 3001];

export const SHARED_NON_SHELL_EXECUTABLE = Bun.which('true') ?? '/usr/bin/true';

export function okOutcome(stdout = '', stderr = ''): CommandOutcome {
  return {
    exitCode: 0,
    signal: null,
    descendantsStopped: false,
    stdout: new TextEncoder().encode(stdout),
    stderr: new TextEncoder().encode(stderr),
  };
}

export function defaultSnapshot(
  unit: string,
  overrides: Partial<DevStandSystemdUnitSnapshot> = {},
): DevStandSystemdUnitSnapshot {
  return {
    unit,
    loadState: 'not-found',
    activeState: 'inactive',
    subState: 'dead',
    fragmentPath: '',
    mainPid: null,
    memoryCurrentBytes: null,
    ...overrides,
  };
}

export function makeSampleDeclaration(overrides: Partial<DevStandDeclarationInput> = {}) {
  return defineDevStand({
    id: 'demo-app',
    envFile: '.env',
    roles: [
      {
        id: 'api',
        cwd: 'apps/api',
        command: { executable: 'bun', args: ['--watch', 'src/server.ts'] },
        environment: { PORT: '3001', NODE_ENV: 'development' },
        memoryMb: 1024,
        stopTimeoutMs: 310_000,
        memoryPause: { mode: 'pausable', reason: 'API dev watcher' },
        readiness: {
          kind: 'http',
          url: 'http://127.0.0.1:3001/health',
          timeoutMs: 20_000,
        },
      },
      {
        id: 'web',
        cwd: 'apps/web',
        envFile: 'apps/web/.env.local',
        command: {
          executable: 'bun',
          args: ['--bun', 'node_modules/.bin/next', 'dev', '-p', '3000'],
        },
        environment: { NODE_ENV: 'development' },
        memoryMb: 2048,
        dependsOn: ['api'],
        memoryPause: { mode: 'pausable', reason: 'Web dev server' },
        readiness: { kind: 'http', url: 'http://localhost:3000', timeoutMs: 60_000 },
      },
    ],
    ...overrides,
  });
}

export async function createFakeExecutable(dir: string, name = 'bun'): Promise<string> {
  const execPath = path.join(dir, name);
  await mkdir(dir, { recursive: true });
  await writeFile(execPath, '#!/bin/sh\nexit 0\n');
  await chmod(execPath, 0o755);
  return execPath;
}

interface MockHost {
  root: string;
  repoRoot: string;
  unitDir: string;
  vendorDir: string;
  policyDir: string;
  stateRoot: string;
  bunPath: string;
  systemctlCalls: Array<{ args: string[]; timeoutMs: number | undefined }>;
  journalCaptureCalls: string[][];
  journalFollowCalls: string[][];
  snapshots: Map<string, DevStandSystemdUnitSnapshot>;
  driver: DevStandHostDriver;
}

export async function createMockHost(
  overrides: Partial<DevStandHostDriver> = {},
): Promise<MockHost> {
  const root = await tempRoot('dev-stand-host-');
  const repoRoot = path.join(root, 'repo');
  const unitDir = path.join(root, 'etc-systemd');
  const vendorDir = path.join(root, 'usr-lib-systemd');
  const policyDir = path.join(root, 'etc-policy');
  const stateRoot = path.join(root, 'var-lib-state');
  const binDir = path.join(root, 'bin');
  await mkdir(path.join(repoRoot, 'apps/api'), { recursive: true });
  await mkdir(path.join(repoRoot, 'apps/web'), { recursive: true });
  /* A repository a stand's user can traverse, whatever umask the runner has: what a test refuses is its own file mode. */
  for (const directory of ['', 'apps', 'apps/api', 'apps/web'])
    await chmod(path.join(repoRoot, directory), 0o755);
  await mkdir(unitDir, { recursive: true });
  await mkdir(vendorDir, { recursive: true });
  await mkdir(policyDir, { recursive: true });
  await mkdir(stateRoot, { recursive: true });
  await mkdir(binDir, { recursive: true });
  /*
   * A runtime named bun that any account can reach, as a shared bin directory is: a named bun is
   * refused unless it is one, and a stand's user must traverse every directory above it.
   */
  const sharedBin = await tempRoot.shortRoot('dev-stand-bun-');
  await chmod(sharedBin, 0o755);
  const bunPath = path.join(sharedBin, 'bun');
  await symlink(SHARED_NON_SHELL_EXECUTABLE, bunPath);

  const systemctlCalls: Array<{ args: string[]; timeoutMs: number | undefined }> = [];
  const journalCaptureCalls: string[][] = [];
  const journalFollowCalls: string[][] = [];
  const snapshots = new Map<string, DevStandSystemdUnitSnapshot>();

  const currentUid = typeof process.geteuid === 'function' ? process.geteuid() : 0;
  const currentGid = typeof process.getegid === 'function' ? process.getegid() : 0;
  const otherUserUid = currentUid === 1000 ? 60000 : 1000;
  const otherUserGid = currentGid === 1001 ? 60001 : 1001;

  const driver = createDefaultDevStandHostDriver({
    platform: 'linux',
    systemdUnitDir: unitDir,
    vendorUnitDirs: [vendorDir],
    policyDir,
    stateRoot,
    effectiveUid: () => 0,
    which: (name) => (name === 'bun' ? bunPath : null),
    lookupPasswd: async (key) => {
      if (key === 'devuser' || key === 1000) {
        return { name: 'devuser', uid: 1000, gid: 1001 };
      }
      if (key === 'otheruser' || key === otherUserUid) {
        return { name: 'otheruser', uid: otherUserUid, gid: otherUserGid };
      }
      if (key === 'root' || key === 0) {
        return { name: 'root', uid: 0, gid: 0 };
      }
      throw new Error(`unknown passwd: ${key}`);
    },
    lookupGroup: async (key) => {
      if (key === 'devgroup' || key === 1001) return { name: 'devgroup', gid: 1001 };
      if (key === 'othergroup' || key === otherUserGid) {
        return { name: 'othergroup', gid: otherUserGid };
      }
      if (key === 'staff' || key === 1002) return { name: 'staff', gid: 1002 };
      if (key === 'root' || key === 0) return { name: 'root', gid: 0 };
      throw new Error(`unknown group: ${key}`);
    },
    runSystemctl: async (args, options) => {
      systemctlCalls.push({ args: [...args], timeoutMs: options?.timeoutMs });
      const action = args[0];
      const separator = args.indexOf('--');
      const targetUnits = separator >= 0 ? args.slice(separator + 1) : [];
      if (action === 'start') {
        for (const unit of targetUnits) {
          const existing = snapshots.get(unit);
          if (
            existing?.activeState === 'activating' &&
            existing.subState === 'auto-restart'
          ) {
            continue;
          }
          if (existing?.activeState === 'failed') continue;
          snapshots.set(
            unit,
            defaultSnapshot(unit, {
              loadState: 'loaded',
              activeState: 'active',
              subState: 'running',
              mainPid: 4000,
              memoryCurrentBytes: 128 * 1024 * 1024,
            }),
          );
        }
      } else if (action === 'stop') {
        for (const unit of targetUnits) {
          snapshots.set(
            unit,
            defaultSnapshot(unit, {
              loadState: 'loaded',
              activeState: 'inactive',
              subState: 'dead',
            }),
          );
        }
      }
      return okOutcome();
    },
    runJournalctlCapture: async (args) => {
      journalCaptureCalls.push([...args]);
      return okOutcome('line-1\nline-2\n');
    },
    runJournalctlFollow: async (args) => {
      journalFollowCalls.push([...args]);
      return 0;
    },
    showUnits: async (units) => {
      const result = new Map<string, DevStandSystemdUnitSnapshot>();
      for (const unit of units) {
        const snapshot = snapshots.get(unit) ?? defaultSnapshot(unit);
        result.set(
          unit,
          snapshot.activeState === 'active'
            ? { controlGroup: `/dev-stands.slice/${unit}`, ...snapshot }
            : snapshot,
        );
      }
      return result;
    },
    probeHttp: async () => ({ ok: true, status: 200 }),
    /* What answers on a port of a stand here is the stand itself. */
    probePort: async () => 'free',
    listeningPorts: async () => STAND_PORTS,
    readMemoryPauses: async () => ({
      status: 'ok',
      observedAt: '2026-12-07T08:00:00.000Z',
      pauses: [],
      history: [],
      configuredStands: [],
    }),
    now: () => new Date('2026-12-07T08:00:00.000Z'),
    sleep: async () => {},
    ...overrides,
  });

  return {
    root,
    repoRoot,
    unitDir,
    vendorDir,
    policyDir,
    stateRoot,
    bunPath,
    systemctlCalls,
    journalCaptureCalls,
    journalFollowCalls,
    snapshots,
    driver,
  };
}

export async function expectRefusalCode(
  action: () => unknown | Promise<unknown>,
  expectedCode: DevStandRefusalCode,
): Promise<DevStandRunnerRefusal> {
  let caught: unknown;
  try {
    await action();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(DevStandRunnerRefusal);
  if (!(caught instanceof DevStandRunnerRefusal)) {
    throw new Error('expected DevStandRunnerRefusal');
  }
  expect(caught.code).toBe(expectedCode);
  return caught;
}
