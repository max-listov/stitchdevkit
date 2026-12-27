import type { CommandOutcome } from '../../../src/command.ts';
import type { LocalMemoryMeasurement } from '../../src/build/local-build-memory.ts';
import type { SystemdStandControl } from '../../src/node/memory/systemd-stand-control.ts';
import type { ReleaseMemory } from '../../src/node/policy/release-memory-contract.ts';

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

/** The lists of a node as a run reads them; what the test leaves out is empty. */
export const releaseMemory = (lists: Partial<ReleaseMemory>): ReleaseMemory => ({
  pauseSystemd: [],
  keepSystemd: [],
  systemdSlice: null,
  ...lists,
});
