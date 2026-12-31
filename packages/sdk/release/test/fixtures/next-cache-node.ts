import { mkdir, readdir, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';
import { ownedByStand } from '../../src/dev-stand/ownership-section.ts';
import type { HostAppsSystemdObservation } from '../../src/host-apps/driver-contract.ts';
import type { ProcessLivenessSample } from '../../src/node/dev-stands/next-cache-discovery.ts';
import type { RoleControlOptions } from '../../src/node/dev-stands/role-control.ts';

const tempRoot = temporaryRoots();
export const IDLE_PROCESSES = async (): Promise<ProcessLivenessSample[]> => [];
export const NO_PAUSED_UNITS = async (): Promise<ReadonlySet<string>> => new Set();

export function makeUnitFile(input: {
  standId: string;
  roleId: string;
  root: string;
  workingDirectory: string;
  command?: string;
}): string {
  return ownedByStand(
    [
      '[Unit]',
      `Description=${input.standId} ${input.roleId}`,
      '[Service]',
      `WorkingDirectory=${input.workingDirectory}`,
      `ExecStart=${input.command ?? '/usr/local/bin/bun run dev'}`,
    ],
    input.standId,
    input.roleId,
    input.root,
  ).contents;
}

export function fakeSystemctl(
  states: Record<string, { activeState: string; mainPid?: number }>,
): RoleControlOptions {
  const observedUnits = new Map<string, HostAppsSystemdObservation>();
  for (const [unit, entry] of Object.entries(states)) {
    observedUnits.set(unit, {
      unit,
      loadState: 'loaded',
      activeState: entry.activeState,
      subState: entry.activeState === 'active' ? 'running' : 'dead',
      result: 'success',
      pid: entry.mainPid ?? null,
      restarts: 0,
      activeEnterTimestampMonotonic: null,
      cpuUsageNSec: null,
      memoryCurrentBytes: null,
      memoryPeakBytes: null,
      memoryHighBytes: null,
      memoryLimitBytes: null,
      cpuQuotaPercent: null,
      tasksCurrent: entry.activeState === 'active' ? 1 : 0,
    });
  }
  return { observedUnits };
}

export async function ageTree(root: string, ageMs: number, nowMs: number): Promise<void> {
  const targetTime = new Date(nowMs - ageMs);
  const stack = [root];
  const dirs: string[] = [];
  for (let current = stack.pop(); current !== undefined; current = stack.pop()) {
    dirs.push(current);
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const child = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(child);
      else if (entry.isFile()) await utimes(child, targetTime, targetTime);
    }
  }
  for (const dir of dirs.reverse()) await utimes(dir, targetTime, targetTime);
}

export async function makeFixtureNode(prefix: string) {
  const base = await tempRoot(prefix);
  const stateRoot = path.join(base, 'state');
  const policyDir = path.join(base, 'etc');
  const unitDir = path.join(base, 'units');
  const profileFile = path.join(policyDir, 'profile.json');
  await Promise.all([
    mkdir(stateRoot, { recursive: true }),
    mkdir(policyDir, { recursive: true }),
    mkdir(unitDir, { recursive: true }),
  ]);
  await writeFile(
    profileFile,
    JSON.stringify({
      schemaVersion: 1,
      nodeId: 'test-dev',
      environment: 'development',
      stateRoot,
      applications: [],
    }),
  );
  return { base, stateRoot, policyDir, unitDir, profileFile };
}
