import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { RELEASE_MEMORY_PAUSES } from '../src/node/memory/stand-pause.ts';
import type { SystemdStandControl } from '../src/node/memory/systemd-stand-control.ts';
import type { ReleaseMemory } from '../src/node/policy/release-memory-contract.ts';
import { restoreSealedFixtureDirectories } from './fixtures/sealed-fixture.ts';

const tempRoot = temporaryRoots({ beforeRemoval: restoreSealedFixtureDirectories });

export const POLICY: ReleaseMemory = {
  schema: 'release-memory/v1',
  pauseSystemd: [
    { unit: 'dev-frontend.service', reason: 'dev server holds 3 GiB' },
    { unit: 'dev-backend.service', reason: 'dev API holds 1 GiB' },
  ],
};

export function memorySystemd(initialOnline: readonly string[]): {
  systemd: SystemdStandControl;
  calls: string[];
  online: Set<string>;
} {
  const online = new Set(initialOnline);
  const held = ['dev-frontend.service', 'dev-backend.service'];
  const calls: string[] = [];
  return {
    calls,
    online,
    systemd: {
      online: async (units) => units.filter((unit) => online.has(unit)),
      fallen: async () => [],
      held: async (units) =>
        units === undefined ? held : units.filter((unit) => held.includes(unit)),
      stop: async (units) => {
        calls.push(`stop:${units.join(',')}`);
        for (const unit of units) online.delete(unit);
      },
      start: async (units) => {
        calls.push(`start:${units.join(',')}`);
        for (const unit of units) online.add(unit);
      },
      sliceServices: async () => [],
    },
  };
}

export async function createUnmanagedNodeRoot(): Promise<string> {
  return await tempRoot('devkit-stand-pauses-unmanaged-');
}

export async function createIsolatedManagedNode(
  options: { withReleaseMemory?: boolean } = {},
) {
  const targetRoot = await tempRoot('devkit-stand-pauses-node-');
  const policyDirectory = path.join(targetRoot, 'etc/stitchdevkit');
  const stateRoot = path.join(targetRoot, 'var/lib/stitchdevkit/apps');
  const recordsDirectory = path.join(stateRoot, RELEASE_MEMORY_PAUSES);
  const progressRoot = path.join(stateRoot, 'run-progress');
  await mkdir(policyDirectory, { recursive: true });
  await mkdir(stateRoot, { recursive: true });

  const profileFile = path.join(policyDirectory, 'apps-profile.json');
  await writeFile(
    profileFile,
    `${JSON.stringify({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'test-node',
      environment: 'test',
      stateRoot,
    })}\n`,
  );
  await writeFile(
    path.join(policyDirectory, 'run-envelope.json'),
    `${JSON.stringify({
      schema: 'node-run-envelope/v2',
      policy: {
        admissionRoot: stateRoot,
        concurrentRuns: 1,
        budget: { memoryMb: 4_096, cpuPercent: 200, scratchMb: 1_024 },
      },
    })}\n`,
  );
  if (options.withReleaseMemory !== false) {
    await writeFile(
      path.join(policyDirectory, 'release-memory.json'),
      `${JSON.stringify(POLICY)}\n`,
    );
  }
  return {
    targetRoot,
    policyDirectory,
    profileFile,
    stateRoot,
    recordsDirectory,
    progressRoot,
  };
}
