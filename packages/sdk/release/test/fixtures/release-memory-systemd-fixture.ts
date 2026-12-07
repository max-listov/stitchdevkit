import type { CommandOutcome } from '../../../src/command.ts';
import type { LocalMemoryMeasurement } from '../../src/build/local-build-memory.ts';
import type { Pm2Control } from '../../src/node/memory/stand-pause.ts';
import type { SystemdStandControl } from '../../src/node/memory/systemd-stand-control.ts';
import type {
  ReleaseMemoryPm2Probe,
  ReleaseMemorySystemdProbe,
} from '../../src/node/policy/release-memory-contract.ts';

export const GIB = 1_024 ** 3;
export const BUDGET = { memoryMb: 8_192, scratchMb: 1_024 };

export function cmdOutcome(stdout: string, exitCode = 0, stderr = ''): CommandOutcome {
  return {
    exitCode,
    signal: null,
    descendantsStopped: false,
    stdout: new TextEncoder().encode(stdout),
    stderr: new TextEncoder().encode(stderr),
  };
}

export function throwingPm2Control(): Pm2Control {
  const fail = (): never => {
    throw new Error('pm2 must not be called on systemd-only config');
  };
  return {
    online: async () => fail(),
    stop: async () => fail(),
    start: async () => fail(),
    fallen: async () => fail(),
    held: async () => fail(),
  };
}

export function throwingSystemdControl(): SystemdStandControl {
  const fail = (): never => {
    throw new Error('systemd must not be called on PM2-only config');
  };
  return {
    online: async () => fail(),
    stop: async () => fail(),
    start: async () => fail(),
    fallen: async () => fail(),
    held: async () => fail(),
    sliceServices: async () => fail(),
  };
}

export function throwingSystemdProbe(): ReleaseMemorySystemdProbe {
  const fail = (): never => {
    throw new Error('systemd probe must not be called on PM2-only config');
  };
  return {
    inspectUnits: async () => fail(),
    sliceServices: async () => fail(),
  };
}

export function throwingPm2Probe(): ReleaseMemoryPm2Probe {
  return {
    held: async () => {
      throw new Error('pm2 probe must not be called on systemd-only config');
    },
  };
}

export function fakePm2(input: {
  online: string[];
  held?: string[];
  fallen?: string[] | null;
}) {
  const online = new Set(input.online);
  const held = new Set(input.held ?? input.online);
  const calls: string[] = [];
  const pm2: Pm2Control = {
    online: async (names) => names.filter((name) => online.has(name)),
    fallen: async (names) =>
      input.fallen === null
        ? null
        : names.filter((name) => (input.fallen ?? []).includes(name)),
    held: async () => [...held],
    stop: async (names) => {
      calls.push(`pm2:stop:${names.join(',')}`);
      for (const name of names) online.delete(name);
    },
    start: async (names) => {
      calls.push(`pm2:start:${names.join(',')}`);
      for (const name of names) online.add(name);
    },
  };
  return { pm2, online, held, calls };
}

export function fakeSystemd(input: {
  online: string[];
  held?: string[];
  fallen?: string[] | null;
  sliceUnits?: Record<string, string[] | null>;
}) {
  const online = new Set(input.online);
  const held = new Set(input.held ?? input.online);
  const calls: string[] = [];
  const systemd: SystemdStandControl = {
    online: async (units) => units.filter((unit) => online.has(unit)),
    fallen: async (units) =>
      input.fallen === null
        ? null
        : units.filter((unit) => (input.fallen ?? []).includes(unit)),
    held: async (units) =>
      units === undefined ? [] : units.filter((unit) => held.has(unit)),
    stop: async (units) => {
      calls.push(`systemd:stop:${units.join(',')}`);
      for (const unit of units) online.delete(unit);
    },
    start: async (units) => {
      calls.push(`systemd:start:${units.join(',')}`);
      for (const unit of units) online.add(unit);
    },
    sliceServices: async (slice) =>
      input.sliceUnits && slice in input.sliceUnits
        ? (input.sliceUnits[slice] ?? null)
        : [],
  };
  return { systemd, online, held, calls };
}

export function measuredLocal(bytes: number): LocalMemoryMeasurement {
  return {
    availableMemoryBytes: bytes,
    hostAvailableMemoryBytes: bytes,
    cgroup: { status: 'not-applicable' },
  };
}
