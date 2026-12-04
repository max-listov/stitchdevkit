import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  type Pm2Control,
  RELEASE_MEMORY_PAUSES,
} from '../src/node/memory/stand-pause.ts';
import type { ReleaseMemory } from '../src/node/policy/release-memory-contract.ts';
import { restoreSealedFixtureDirectories } from './fixtures/sealed-fixture.ts';

const tempRoot = temporaryRoots({ beforeRemoval: restoreSealedFixtureDirectories });

export const POLICY: ReleaseMemory = {
  schema: 'release-memory/v1',
  pausePm2: [
    { name: 'dev-frontend', reason: 'dev server holds 3 GiB' },
    { name: 'dev-backend', reason: 'dev API holds 1 GiB' },
  ],
};

export function memoryPm2(initialOnline: readonly string[]): {
  pm2: Pm2Control;
  calls: string[];
  online: Set<string>;
} {
  const online = new Set(initialOnline);
  const held = ['dev-frontend', 'dev-backend'];
  const calls: string[] = [];
  return {
    calls,
    online,
    pm2: {
      online: async (names) => names.filter((name) => online.has(name)),
      fallen: async () => [],
      held: async () => held,
      stop: async (names) => {
        calls.push(`stop:${names.join(',')}`);
        for (const name of names) online.delete(name);
      },
      start: async (names) => {
        calls.push(`start:${names.join(',')}`);
        for (const name of names) online.add(name);
      },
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
