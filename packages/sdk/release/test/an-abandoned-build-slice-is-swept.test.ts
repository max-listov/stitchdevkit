import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  buildSliceName,
  sweepAbandonedBuildSlices,
  UNRECORDED_BUILD_SLICE_MIN_AGE_MS,
} from '../src/build/build-resource-host.ts';

const tempRoot = temporaryRoots();

describe('a build slice', () => {
  test('is stopped and forgotten once its state root is gone, and kept while it exists', async () => {
    const root = await tempRoot('build-slice-sweep-');
    const registry = path.join(root, 'registry');
    await mkdir(registry);
    const live = path.join(root, 'live-state');
    await mkdir(live);
    const gone = path.join(root, 'gone-state');
    for (const stateRoot of [live, gone]) {
      await writeFile(path.join(registry, buildSliceName(stateRoot)), `${stateRoot}\n`);
    }
    const stopped: string[] = [];

    const swept = await sweepAbandonedBuildSlices({
      registry,
      cgroupRoot: await tempRoot('build-slice-cgroups-'),
      stop: async (slice) => {
        stopped.push(slice);
      },
    });

    expect(swept).toEqual([buildSliceName(gone)]);
    expect(stopped).toEqual([buildSliceName(gone)]);
    expect(await readdir(registry)).toEqual([buildSliceName(live)]);
  });

  test('a registry that does not exist yet sweeps nothing', async () => {
    const stopped: string[] = [];
    expect(
      await sweepAbandonedBuildSlices({
        registry: path.join(os.tmpdir(), `absent-registry-${process.pid}`),
        cgroupRoot: await tempRoot('build-slice-cgroups-'),
        stop: async (slice) => {
          stopped.push(slice);
        },
      }),
    ).toEqual([]);
    expect(stopped).toEqual([]);
  });

  test('one nobody recorded is stopped only when it is empty and has been for the minimum age', async () => {
    const root = await tempRoot('build-slice-unrecorded-');
    const registry = path.join(root, 'registry');
    const cgroups = path.join(root, 'cgroups');
    await mkdir(registry);
    const now = Date.parse('2026-10-13T00:00:00Z');
    const slice = async (
      seed: string,
      events: string | null,
      ageMs: number,
    ): Promise<string> => {
      const name = buildSliceName(seed);
      const group = path.join(cgroups, name);
      await mkdir(group, { recursive: true });
      if (events !== null) await writeFile(path.join(group, 'cgroup.events'), events);
      const at = new Date(now - ageMs);
      await utimes(group, at, at);
      return name;
    };
    const old = UNRECORDED_BUILD_SLICE_MIN_AGE_MS + 1000;
    const abandoned = await slice('abandoned', 'populated 0\nfrozen 0\n', old);
    /* The edge: just started, its record not yet written. */
    await slice('just-started', 'populated 0\nfrozen 0\n', 1000);
    await slice('building', 'populated 1\nfrozen 0\n', old);
    await slice('unreadable', null, old);
    /* Recorded, root present: the first pass owns it, the second leaves it whatever its age. */
    const live = path.join(root, 'live-state');
    await mkdir(live);
    await writeFile(path.join(registry, buildSliceName(live)), `${live}\n`);
    await mkdir(path.join(cgroups, buildSliceName(live)));
    await writeFile(
      path.join(cgroups, buildSliceName(live), 'cgroup.events'),
      'populated 0\n',
    );
    await utimes(
      path.join(cgroups, buildSliceName(live)),
      new Date(now - old),
      new Date(now - old),
    );
    /* Not a build slice at all. */
    await mkdir(path.join(cgroups, 'user.slice'));
    const stopped: string[] = [];

    const swept = await sweepAbandonedBuildSlices({
      registry,
      cgroupRoot: cgroups,
      now,
      stop: async (name) => {
        stopped.push(name);
      },
    });

    expect(swept).toEqual([abandoned]);
    expect(stopped).toEqual([abandoned]);
  });
});
