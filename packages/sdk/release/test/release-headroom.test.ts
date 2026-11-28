import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  measureReleaseHeadroom,
  measureSliceMemory,
  releaseHeadroomRefusal,
  releaseHeadroomRequirement,
} from '../src/release/headroom.ts';
import { measureAvailableMemory } from '../src/system/cgroup-memory.ts';

const GIB = 1024 ** 3;

/** The room alone, without the state of the cgroup that set it. */
async function measureSliceMemoryRoom(
  ...input: Parameters<typeof measureSliceMemory>
): Promise<number | null> {
  return (await measureSliceMemory(...input))?.headroomBytes ?? null;
}
const required = { memoryBytes: 4 * GIB, diskBytes: 8 * GIB };

test('the transaction checks the exact budget the run declares', () => {
  expect(
    releaseHeadroomRequirement({
      memoryMb: 4 * 1024,
      scratchMb: 8 * 1024,
    }),
  ).toEqual(required);
});

/**
 * A release used to ask the machine nothing.
 *
 * Measured on a shared node, 2026-09-09: the canonical transaction was stopped
 * twice by the supervisor watching system memory, both times on its second line
 * of output, having done nothing. Both times the state happened to be clean —
 * no tag, no worktree — and that was luck. The same death after the tag, or
 * between publication and replication, is unpicked by hand.
 */
describe('a run refuses a machine that cannot hold it', () => {
  test('a machine with room is not refused', () => {
    expect(
      releaseHeadroomRefusal({
        measured: { availableMemoryBytes: 6 * GIB, freeDiskBytes: 20 * GIB },
        required,
        subject: 'release',
      }),
    ).toBeNull();
  });

  /* Exactly at the requirement is enough: a threshold refuses below itself. */
  test('exactly the requirement is enough', () => {
    expect(
      releaseHeadroomRefusal({
        measured: { availableMemoryBytes: 4 * GIB, freeDiskBytes: 8 * GIB },
        required,
        subject: 'release',
      }),
    ).toBeNull();
  });

  test('the refusal names what is short and by how much, for memory', () => {
    const refusal = releaseHeadroomRefusal({
      measured: { availableMemoryBytes: 2 * GIB, freeDiskBytes: 20 * GIB },
      required,
      subject: 'release',
    });

    expect(refusal).toContain('memory: 2.00 GiB available, 4.00 GiB required');
    expect(refusal).not.toContain('disk:');
  });

  test('and for disk, without borrowing the other one', () => {
    const refusal = releaseHeadroomRefusal({
      measured: { availableMemoryBytes: 6 * GIB, freeDiskBytes: 1 * GIB },
      required,
      subject: 'release',
    });

    expect(refusal).toContain('disk: 1.00 GiB free, 8.00 GiB required');
    expect(refusal).not.toContain('memory:');
  });

  /* A test run waiting for memory once said "this machine cannot hold the release". */
  test('a run is refused as a run and a release as a release, by the same numbers', () => {
    const measured = { availableMemoryBytes: 2 * GIB, freeDiskBytes: 20 * GIB };
    const run = releaseHeadroomRefusal({ measured, required, subject: 'run' });
    expect(run).toBe(
      "run-headroom-insufficient: the node's run budget does not fit now — memory: 2.00 GiB available, 4.00 GiB required.",
    );
    const release = releaseHeadroomRefusal({ measured, required, subject: 'release' });
    expect(release).toStartWith(
      'release-headroom-insufficient: this machine cannot hold the release — memory: 2.00 GiB available, 4.00 GiB required.',
    );
  });

  /* Both short is one refusal naming both, not the first one it noticed. */
  test('both short are both named', () => {
    const refusal = releaseHeadroomRefusal({
      measured: { availableMemoryBytes: 1 * GIB, freeDiskBytes: 1 * GIB },
      required,
      subject: 'release',
    });

    expect(refusal).toContain('memory:');
    expect(refusal).toContain('disk:');
  });
});

/**
 * `freemem()` answers with memory nobody is using, which on a healthy Linux box
 * is a small number: reclaimable page cache is not free by that count and is
 * free in every sense that matters to a run about to start.
 */
describe('available memory is what a new workload can take', () => {
  test('the measurement is a plausible figure on this machine', async () => {
    const available = await measureAvailableMemory();

    expect(available).toBeGreaterThan(0);
    expect(Number.isSafeInteger(available)).toBe(true);
  });

  test('headroom carries both numbers from the machine it was asked about', async () => {
    const headroom = await measureReleaseHeadroom(process.cwd());

    expect(headroom.availableMemoryBytes).toBeGreaterThan(0);
    expect(headroom.freeDiskBytes).toBeGreaterThan(0);
  });
});

/**
 * A slice shares its limit with everything placed in it.
 *
 * Measured on a development node, 2026-09-29: 6.6 GiB available on the machine,
 * a 6 GiB budget admitted, and 4 GiB left under the limit of the slice the gate
 * ran in — the memcg killer took the typecheck halfway through the release.
 */
describe('a run placed in a slice is measured against what the slice has left', () => {
  const tempRoot = temporaryRoots();
  /** The classes of `memory.stat` the headroom reads; each defaults to none, so a test names only what it proves. */
  interface StatValues {
    inactiveFile?: number;
    activeFile?: number;
    fileMapped?: number;
    slabReclaimable?: number;
    dirty?: number;
    writeback?: number;
    anon?: number;
  }
  async function hierarchy(
    groups: Record<string, { max: string; current: number } & StatValues>,
  ): Promise<string> {
    const root = await tempRoot('devkit-slice-room-');
    for (const [group, values] of Object.entries(groups)) {
      const directory = path.join(root, group);
      await mkdir(directory, { recursive: true });
      await writeFile(path.join(directory, 'memory.max'), `${values.max}\n`);
      await writeFile(path.join(directory, 'memory.current'), `${values.current}\n`);
      await writeFile(
        path.join(directory, 'memory.stat'),
        [
          `anon ${values.anon ?? 1}`,
          `inactive_file ${values.inactiveFile ?? 0}`,
          `active_file ${values.activeFile ?? 0}`,
          `file_mapped ${values.fileMapped ?? 0}`,
          `slab_reclaimable ${values.slabReclaimable ?? 0}`,
          `file_dirty ${values.dirty ?? 0}`,
          `file_writeback ${values.writeback ?? 0}`,
          '',
        ].join('\n'),
      );
    }
    return root;
  }

  test('the tightest limit on the way up, with droppable cache not counted as use', async () => {
    const root = await hierarchy({
      'dev.slice': { max: 'max', current: 9 * GIB },
      'dev.slice/dev-workload.slice': {
        max: String(12 * GIB),
        current: 8 * GIB,
        inactiveFile: GIB / 2,
      },
    });
    expect(await measureSliceMemoryRoom('dev-workload.slice', root)).toBe(4.5 * GIB);
  });

  test('a parent tighter than the slice is the answer', async () => {
    const root = await hierarchy({
      'dev.slice': { max: String(10 * GIB), current: 9 * GIB },
      'dev.slice/dev-workload.slice': { max: String(12 * GIB), current: 2 * GIB },
    });
    expect(await measureSliceMemoryRoom('dev-workload.slice', root)).toBe(GIB);
  });

  test('no limit anywhere, or no hierarchy, is no answer rather than zero', async () => {
    const root = await hierarchy({
      'dev.slice': { max: 'max', current: GIB },
      'dev.slice/dev-workload.slice': { max: 'max', current: GIB },
    });
    expect(await measureSliceMemoryRoom('dev-workload.slice', root)).toBeNull();
    expect(await measureSliceMemoryRoom('absent.slice', root)).toBeNull();
  });

  test('a run measuring from inside its own scope does not count itself twice', async () => {
    const root = await hierarchy({
      'dev.slice': { max: 'max', current: 0 },
      'dev.slice/dev-workload.slice': { max: String(12 * GIB), current: 8 * GIB },
      'dev.slice/dev-workload.slice/devkit-run-0123456789ab.scope': {
        max: String(6 * GIB),
        current: 2 * GIB,
        inactiveFile: GIB / 2,
      },
    });
    const own = '/dev.slice/dev-workload.slice/devkit-run-0123456789ab.scope';
    /* The slice's other tenants hold 6.5 GiB; what the run itself holds is its own budget. */
    expect(await measureSliceMemoryRoom('dev-workload.slice', root, own)).toBe(5.5 * GIB);
    expect(await measureSliceMemoryRoom('dev-workload.slice', root)).toBe(4 * GIB);
    /* A cgroup outside the slice is not the run's scope inside it. */
    expect(
      await measureSliceMemoryRoom('dev-workload.slice', root, '/user.slice/x.scope'),
    ).toBe(4 * GIB);
  });

  test('the refusal names the slice that was short, not the machine', async () => {
    const root = await hierarchy({
      'dev.slice': { max: 'max', current: GIB },
      'dev.slice/dev-workload.slice': { max: String(5 * GIB), current: 2 * GIB },
    });
    const measured = await measureReleaseHeadroom(process.cwd(), {
      slice: 'dev-workload.slice',
      cgroupRoot: root,
      measureMemory: async () => 6 * GIB,
    });
    expect(measured.memoryLimitedBy).toBe('dev-workload.slice');
    expect(measured.availableMemoryBytes).toBe(3 * GIB);
    expect(releaseHeadroomRefusal({ measured, required, subject: 'release' })).toContain(
      'memory: 3.00 GiB available in dev-workload.slice, 4.00 GiB required',
    );
    /* A slice with more room than the machine does not raise the machine's figure. */
    const roomy = await hierarchy({
      'dev.slice': { max: 'max', current: 0 },
      'dev.slice/dev-workload.slice': { max: String(4096 * GIB), current: 0 },
    });
    const machine = await measureReleaseHeadroom(process.cwd(), {
      slice: 'dev-workload.slice',
      cgroupRoot: roomy,
      measureMemory: async () => 2 * GIB,
    });
    expect(machine.memoryLimitedBy).toBeUndefined();
    expect(machine.availableMemoryBytes).toBe(2 * GIB);
  });

  /*
   * What counts as droppable. Page cache the kernel gives back when memory is wanted is not
   * use, and counting it as use refused a release at 5.8 of 6 GiB on a slice whose reclaim
   * returned 1.9 GiB. Three classes are counted and one is subtracted; every other class of
   * memory stays use, and each case below moves one class and asks what changed.
   */
  const SLICE = 'dev-workload.slice';
  const SLICE_GROUP = 'dev.slice/dev-workload.slice';
  async function sliceWith(values: { current: number } & StatValues): Promise<string> {
    return hierarchy({
      'dev.slice': { max: 'max', current: 0 },
      [SLICE_GROUP]: { max: String(16 * GIB), ...values },
    });
  }

  test('inactive file, unmapped active file and reclaimable slab are droppable, dirty pages are not', async () => {
    const root = await sliceWith({
      current: 12 * GIB,
      inactiveFile: 2 * GIB,
      activeFile: GIB,
      fileMapped: GIB / 2,
      slabReclaimable: GIB / 2,
      dirty: GIB / 4,
    });
    /* 2 + (1 - 0.5) + 0.5 - 0.25 = 2.75 GiB droppable, so 12 - 2.75 is in use. */
    expect(await measureSliceMemoryRoom(SLICE, root)).toBe(16 * GIB - 9.25 * GIB);
  });

  test('each class moves the figure on its own, and anonymous memory never does', async () => {
    const base = { current: 12 * GIB };
    const room = async (extra: StatValues) =>
      measureSliceMemoryRoom(SLICE, await sliceWith({ ...base, ...extra }));
    const none = await room({});
    expect(none).toBe(4 * GIB);
    expect(await room({ inactiveFile: GIB })).toBe(5 * GIB);
    expect(await room({ activeFile: GIB })).toBe(5 * GIB);
    expect(await room({ slabReclaimable: GIB })).toBe(5 * GIB);
    /* The controls: use that is not cache stays use however much of it there is. */
    expect(await room({ anon: 12 * GIB })).toBe(4 * GIB);
    expect(await room({ dirty: GIB })).toBe(4 * GIB);
    expect(await room({ writeback: GIB })).toBe(4 * GIB);
  });

  test('a mapped file is a running binary, so it takes back from active file and never adds to it', async () => {
    /* The state this host showed: more of the file cache is mapped than the active list holds. */
    const root = await sliceWith({
      current: 12 * GIB,
      activeFile: GIB / 4,
      fileMapped: GIB / 2,
    });
    expect(await measureSliceMemoryRoom(SLICE, root)).toBe(4 * GIB);
  });

  test('droppable memory is never more than the cgroup uses, and a missing class counts as none', async () => {
    const overstated = await sliceWith({ current: 2 * GIB, inactiveFile: 5 * GIB });
    expect(await measureSliceMemoryRoom(SLICE, overstated)).toBe(16 * GIB);
    /* An older kernel's `memory.stat` without the newer lines must understate, not overstate. */
    const root = await tempRoot('devkit-slice-room-old-kernel-');
    const directory = path.join(root, SLICE_GROUP);
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, 'memory.max'), `${16 * GIB}\n`);
    await writeFile(path.join(directory, 'memory.current'), `${12 * GIB}\n`);
    await writeFile(path.join(directory, 'memory.stat'), `inactive_file ${GIB}\n`);
    expect(await measureSliceMemoryRoom(SLICE, root)).toBe(5 * GIB);
  });

  test('a slice state read from a live node: what the figure was and what it is', async () => {
    /* `memory.stat` of a development slice, read at one instant (bytes as the kernel gave them). */
    const root = await sliceWith({
      current: 11_837_403_136,
      anon: 7_895_719_936,
      inactiveFile: 2_632_921_088,
      activeFile: 275_099_648,
      fileMapped: 485_056_512,
      slabReclaimable: 448_666_160,
      dirty: 54_128_640,
    });
    const measured = await measureSliceMemory(SLICE, root);
    if (!measured) throw new Error('the slice has a limit');
    expect(measured.reclaimable).toEqual({
      inactiveFile: 2_632_921_088,
      activeFileUnmapped: 0,
      slabReclaimable: 448_666_160,
      dirty: 54_128_640,
      total: 3_027_458_608,
    });
    /* Inactive file alone, the earlier figure, leaves 448,666,160 less than the classes above give back. */
    expect(measured.headroomBytes).toBe(16 * GIB - (11_837_403_136 - 3_027_458_608));
  });

  test('the refusal shows the arithmetic: the limit, the use, each droppable class and what was not counted', async () => {
    const root = await sliceWith({
      current: 14 * GIB,
      anon: 9 * GIB,
      inactiveFile: GIB,
      activeFile: GIB,
      fileMapped: GIB / 2,
      slabReclaimable: GIB / 2,
      dirty: GIB / 4,
    });
    const measured = await measureReleaseHeadroom(process.cwd(), {
      slice: SLICE,
      cgroupRoot: root,
      measureMemory: async () => 64 * GIB,
    });
    const refusal = releaseHeadroomRefusal({ measured, required, subject: 'release' });
    expect(refusal).toContain(
      'memory: 3.75 GiB available in dev-workload.slice, 4.00 GiB required',
    );
    expect(refusal).toContain(
      '/dev.slice/dev-workload.slice: limit 16.00 GiB, in use 14.00 GiB, counted as reclaimable 1.75 GiB (inactive file 1.00 GiB + unmapped active file 0.50 GiB + reclaimable slab 0.50 GiB − dirty 0.25 GiB)',
    );
    expect(refusal).toContain('not counted: anon 9.00 GiB, mapped file 0.50 GiB');
    /* A machine-limited refusal has no cgroup to describe and says nothing about one. */
    const machine = await measureReleaseHeadroom(process.cwd(), {
      measureMemory: async () => 2 * GIB,
    });
    expect(
      releaseHeadroomRefusal({ measured: machine, required, subject: 'release' }),
    ).not.toContain('limit ');
  });
});
