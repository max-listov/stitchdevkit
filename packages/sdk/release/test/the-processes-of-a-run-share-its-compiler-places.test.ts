import { describe, expect, test } from 'bun:test';
import { chown, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { testRequiring } from '../../../../test/fixtures/native-required.ts';
import { runProcess, runProcessSync } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  COMPILER_SLOT_COUNT,
  COMPILER_SLOT_COUNT_ENVIRONMENT,
  COMPILER_SLOTS_ENVIRONMENT,
  COMPILER_WEIGHT_LOG_ENVIRONMENT,
  compilerSlotCount,
} from '../../src/compiler-admission.ts';
import {
  COMPILER_PLACE_CACHE_DIR_ENVIRONMENT,
  COMPILER_PROFILE_CWD_ENVIRONMENT,
  type CompilerPlaceWeight,
  compilerPlaceProfilePath,
  compilerPlaceWeight,
  decideCompilerPlaces,
  describeCompilerPlaces,
  nextCompilerPlaceProfile,
  resolveCompilerPlaceProfilePath,
  withRunCompilerPlaces,
} from '../src/node/run-compiler-places.ts';
import type { NodeRunPlace } from '../src/node/run-place-acquire.ts';
import { parseRunArguments } from '../src/node/run-place-args.ts';
import { runInNodePlace } from '../src/node/run-place-command.ts';

/*
 * `devkit run -- bun test --parallel=N` started N processes, and each held its own three compiler
 * places, so a run could hold 3N compilers at once. A run now names one directory of places for
 * every process it starts, as many as its memory takes at what a compiler weighs.
 */

const tempRoot = temporaryRoots();
const ADMISSION = path.resolve(import.meta.dir, '../../src/compiler-admission.ts');

/**
 * A stand-in compiler: it says it runs, optionally holds memory, and stays until it sees every
 * compiler the run could start at once, or for a bounded while when places keep the others out.
 */
function probeSource(options: {
  holdMs: number;
  allocMb: number;
  onceMarker?: string;
}): string {
  const markerGuard = options.onceMarker
    ? `if (await Bun.file(${JSON.stringify(options.onceMarker)}).exists()) process.exit(0);\n`
    : '';
  const allocate =
    options.allocMb > 0
      ? `const weight = Buffer.alloc(${options.allocMb} * 1024 * 1024, 1);\n`
      : '';
  const touch = options.allocMb > 0 ? 'weight.fill(2);\n' : '';
  const recordMarker = options.onceMarker
    ? `await writeFile(${JSON.stringify(options.onceMarker)}, '1');\n`
    : '';
  return `
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
${markerGuard}const dir = process.argv[2];
const mine = path.join(dir, 'running', String(process.pid));
await mkdir(path.join(dir, 'running'), { recursive: true });
await writeFile(mine, '');
${allocate}let most = 0;
const until = performance.now() + ${options.holdMs};
while (performance.now() < until) {
  most = Math.max(most, (await readdir(path.join(dir, 'running'))).length);
  if (most >= 6) break;
  await Bun.sleep(50);
}
await writeFile(path.join(dir, 'most-' + process.pid), String(most));
${touch}${recordMarker}await rm(mine);
`;
}

/** A test file that starts `probes` compilers at once through the places, as a fixture does. */
const testFile = (probe: string, dir: string, probes: number) => `
import { test } from 'bun:test';
import { withCompilerSlot } from ${JSON.stringify(ADMISSION)};
test('compiles', async () => {
  await Promise.all(${JSON.stringify(Array.from({ length: probes }, (_, index) => index))}.map(() => withCompilerSlot(async () => {
    const child = Bun.spawn([process.execPath, ${JSON.stringify(probe)}, ${JSON.stringify(dir)}]);
    if ((await child.exited) !== 0) throw new Error('the probe failed');
  })));
}, 120_000);
`;

async function project(
  options: {
    holdMs?: number;
    allocMb?: number;
    fileNames?: readonly string[];
    probesPerFile?: number;
    onceMarker?: boolean;
  } = {},
) {
  const holdMs = options.holdMs ?? 350;
  const allocMb = options.allocMb ?? 0;
  const fileNames = options.fileNames ?? ['a', 'b'];
  const probesPerFile = options.probesPerFile ?? 3;
  const root = await tempRoot('compiler-places-');
  const dir = path.join(root, 'seen');
  const probe = path.join(root, 'probe.ts');
  await Bun.write(
    probe,
    probeSource({
      holdMs,
      allocMb,
      ...(options.onceMarker ? { onceMarker: path.join(dir, 'measured.marker') } : {}),
    }),
  );
  const files = fileNames.map((name) => path.join(root, `${name}.test.ts`));
  for (const file of files) await Bun.write(file, testFile(probe, dir, probesPerFile));
  const most = async () => {
    const seen = (await readdir(dir)).filter((name) => name.startsWith('most-'));
    const counts = await Promise.all(
      seen.map(async (name) => Number(await readFile(path.join(dir, name), 'utf8'))),
    );
    return { compilers: counts.length, most: Math.max(0, ...counts) };
  };
  const argv: [string, ...string[]] = [
    process.execPath,
    'test',
    ...(files.length > 1 ? [`--parallel=${files.length}`] : []),
    ...files,
  ];
  return { root, dir, files, argv, most };
}

/** A place on a node with a 9216 MiB envelope, granted without a scope. */
const PLACE: Extract<NodeRunPlace, { status: 'granted' }> = {
  status: 'granted',
  held: null,
  wrapper: [],
  memoryMb: 9_216,
  release: async () => {},
};

describe('the processes of one run share its compiler places', () => {
  test('two --parallel processes of a run hold no more compilers than the run has places', async () => {
    const run = async (compilerMemoryMb?: number) => {
      const fixture = await project();
      const lines: string[] = [];
      const outcome = await runInNodePlace({
        label: 'parallel-compilers',
        argv: fixture.argv,
        ...(compilerMemoryMb === undefined ? {} : { compilerMemoryMb }),
        report: (line) => lines.push(line),
        deps: {
          held: () => null,
          heldQueue: async () => null,
          disk: null,
          ambientEnvironment: {
            PATH: Bun.env.PATH ?? '/usr/bin:/bin',
            HOME: fixture.root,
            XDG_CACHE_HOME: path.join(fixture.root, 'cache'),
          },
          take: async () => PLACE,
        },
      });
      /* The envelope is the place's, or the tighter cgroup this test itself runs in. */
      const decision = lines.find((line) => line.startsWith('→ compiler places: ')) ?? '';
      const said =
        /^→ compiler places: (\d+) \(envelope (\d+) MiB, per place (\d+) MiB (.+)\)$/u.exec(
          decision,
        );
      if (said === null) throw new Error(`no decision line in ${JSON.stringify(lines)}`);
      return {
        outcome,
        places: Number(said[1]),
        envelopeMb: Number(said[2]),
        placeMb: Number(said[3]),
        source: said[4],
        ...(await fixture.most()),
      };
    };
    const assumed = await run();
    expect(assumed).toMatchObject({
      outcome: { status: 'ran', exitCode: 0 },
      placeMb: 3_072,
      source: 'assumed until a run measures it',
      compilers: 6,
    });
    expect(assumed.envelopeMb).toBeLessThanOrEqual(9_216);
    expect(assumed.places).toBe(
      decideCompilerPlaces(assumed.envelopeMb, { mb: 3_072, source: 'assumed' }),
    );
    expect(assumed.most).toBe(assumed.places);
    /* A compiler declared to weigh 4 GiB: one place in this envelope, one compiler at a time. */
    const declared = await run(4_096);
    expect(declared).toMatchObject({
      places: 1,
      placeMb: 4_096,
      source: 'declared',
      compilers: 6,
      most: 1,
    });

    /* Control: the same two processes without the run's places hold three compilers each. */
    const alone = await project({ holdMs: 1_500, allocMb: 0 });
    const result = await runProcess(alone.argv, alone.root, {
      timeoutMs: 120_000,
      environment: { PATH: Bun.env.PATH ?? '/usr/bin:/bin', HOME: alone.root },
    });
    expect(result.exitCode).toBe(0);
    expect(await alone.most()).toEqual({ compilers: 6, most: 6 });
  }, 240_000);

  test('the next run of the command weighs a place by what this one measured', async () => {
    const fixture = await project({
      /* The weight sampler ticks every second; hold past two intervals so load jitter cannot miss it. */
      holdMs: 2_200,
      allocMb: 96,
      fileNames: ['a'],
      probesPerFile: 1,
      onceMarker: true,
    });
    const lines: string[] = [];
    const ambientEnvironment = {
      PATH: Bun.env.PATH ?? '/usr/bin:/bin',
      HOME: fixture.root,
      XDG_CACHE_HOME: path.join(fixture.root, 'cache'),
    };
    const once = () =>
      runInNodePlace({
        label: 'parallel-compilers',
        argv: fixture.argv,
        report: (line) => lines.push(line),
        deps: {
          held: () => null,
          heldQueue: async () => null,
          disk: null,
          ambientEnvironment,
          take: async () => PLACE,
        },
      });
    expect(await once()).toEqual({ status: 'ran', exitCode: 0 });
    expect(await once()).toEqual({ status: 'ran', exitCode: 0 });
    const decisions = lines.filter((line) => line.startsWith('→ compiler places: '));
    expect(decisions[0]).toContain('assumed until a run measures it');
    /* The probe holds 96 MiB; a place weighs at least the floor of 256. */
    expect(decisions[1]).toMatch(
      /per place \d+ MiB measured by the last run, peak \d+ MiB \+ 25 %\)$/u,
    );
  }, 240_000);
});

describe('a run that does not finish never lowers the weight of a place', () => {
  test('the last finished run sets the weight; an unfinished one only raises it, and says so', async () => {
    const root = await tempRoot('compiler-weight-');
    const environment = {
      PATH: Bun.env.PATH,
      HOME: root,
      XDG_CACHE_HOME: path.join(root, 'cache'),
    };
    const lines: string[] = [];
    /* One run of the command: its compilers peak at `peakMb`, and it ends or is cut short. */
    const run = (peakMb: number, finishes: boolean) =>
      withRunCompilerPlaces(
        {
          environment,
          cwd: root,
          argv: ['bun', 'test', 'weight'],
          memoryMb: 9_216,
          report: (line) => lines.push(line),
          readCgroupMemoryLimitMb: async () => null,
        },
        async (additions) => {
          const log = additions[COMPILER_WEIGHT_LOG_ENVIRONMENT];
          if (log === undefined) throw new Error('no weight log named');
          await writeFile(log, `${JSON.stringify({ peakMb })}\n`);
          if (!finishes) throw new Error('cut short');
        },
      ).catch((error: unknown) => {
        if (!(error instanceof Error) || error.message !== 'cut short') throw error;
      });
    await run(2_000, true);
    await run(800, false);
    await run(3_000, false);
    await run(1_200, true);
    await run(1_300, false);
    expect(lines.map((line) => line.replace(/^.*per place /u, ''))).toEqual([
      '3072 MiB assumed until a run measures it)',
      '2500 MiB measured by the last run, peak 2000 MiB + 25 %)',
      /* The run cut short at 800 MiB kept the finished run's 2000. */
      '2500 MiB measured by the last run, peak 2000 MiB + 25 %)',
      /* One cut short above it raises the weight, and is said to be unfinished. */
      '3750 MiB measured by a run that did not finish, peak 3000 MiB + 25 %)',
      /* A finished run sets the weight again, lower or not. */
      '1500 MiB measured by the last run, peak 1200 MiB + 25 %)',
    ]);
    expect(
      nextCompilerPlaceProfile(
        { version: 2, placeMb: 1_200, complete: true },
        1_300,
        false,
      ),
    ).toEqual({
      version: 2,
      placeMb: 1_300,
      complete: false,
    });
  });

  test('ephemeral checkouts and homes share one compiler profile when profile cwd and cache dir are anchored', async () => {
    const root = await tempRoot('compiler-profile-anchor-');
    const checkout = path.join(root, 'checkout');
    const sharedCache = path.join(root, 'shared-profile-cache');
    const firstTree = path.join(root, 'run-1', 'tree');
    const secondTree = path.join(root, 'run-2', 'tree');
    const firstHome = path.join(root, 'home-1');
    const secondHome = path.join(root, 'home-2');
    const argv = ['bun', 'run', 'test'];

    const anchoredFirst = {
      HOME: firstHome,
      [COMPILER_PROFILE_CWD_ENVIRONMENT]: checkout,
      [COMPILER_PLACE_CACHE_DIR_ENVIRONMENT]: sharedCache,
    };
    const anchoredSecond = {
      HOME: secondHome,
      [COMPILER_PROFILE_CWD_ENVIRONMENT]: checkout,
      [COMPILER_PLACE_CACHE_DIR_ENVIRONMENT]: sharedCache,
    };
    const firstPath = resolveCompilerPlaceProfilePath(anchoredFirst, firstTree, argv);
    const secondPath = resolveCompilerPlaceProfilePath(anchoredSecond, secondTree, argv);
    expect(firstPath).not.toBeNull();
    expect(firstPath).toBe(secondPath);
    expect(path.dirname(firstPath ?? '')).toBe(sharedCache);

    const anchoredLines: string[] = [];
    await withRunCompilerPlaces(
      {
        environment: anchoredFirst,
        cwd: firstTree,
        argv,
        memoryMb: 9_216,
        report: (line) => anchoredLines.push(line),
        readCgroupMemoryLimitMb: async () => null,
      },
      async (additions) => {
        const log = additions[COMPILER_WEIGHT_LOG_ENVIRONMENT];
        if (log === undefined) throw new Error('no weight log named');
        await writeFile(log, `${JSON.stringify({ peakMb: 1_600 })}\n`);
      },
    );
    await withRunCompilerPlaces(
      {
        environment: anchoredSecond,
        cwd: secondTree,
        argv,
        memoryMb: 9_216,
        report: (line) => anchoredLines.push(line),
        readCgroupMemoryLimitMb: async () => null,
      },
      async () => {},
    );
    expect(anchoredLines.map((line) => line.replace(/^.*per place /u, ''))).toEqual([
      '3072 MiB assumed until a run measures it)',
      '2000 MiB measured by the last run, peak 1600 MiB + 25 %)',
    ]);
    expect(await readdir(sharedCache)).toEqual([path.basename(firstPath ?? '')]);

    /* Negative control: without the overrides, distinct checkouts and homes keep separate profiles. */
    const unanchoredFirst = { HOME: firstHome };
    const unanchoredSecond = { HOME: secondHome };
    expect(resolveCompilerPlaceProfilePath(unanchoredFirst, firstTree, argv)).toBe(
      compilerPlaceProfilePath(path.join(firstHome, '.cache'), firstTree, argv),
    );
    expect(resolveCompilerPlaceProfilePath(unanchoredSecond, secondTree, argv)).toBe(
      compilerPlaceProfilePath(path.join(secondHome, '.cache'), secondTree, argv),
    );
    const unanchoredLines: string[] = [];
    await withRunCompilerPlaces(
      {
        environment: unanchoredFirst,
        cwd: firstTree,
        argv,
        memoryMb: 9_216,
        report: (line) => unanchoredLines.push(line),
        readCgroupMemoryLimitMb: async () => null,
      },
      async (additions) => {
        const log = additions[COMPILER_WEIGHT_LOG_ENVIRONMENT];
        if (log === undefined) throw new Error('no weight log named');
        await writeFile(log, `${JSON.stringify({ peakMb: 1_600 })}\n`);
      },
    );
    await withRunCompilerPlaces(
      {
        environment: unanchoredSecond,
        cwd: secondTree,
        argv,
        memoryMb: 9_216,
        report: (line) => unanchoredLines.push(line),
        readCgroupMemoryLimitMb: async () => null,
      },
      async () => {},
    );
    expect(unanchoredLines.map((line) => line.replace(/^.*per place /u, ''))).toEqual([
      '3072 MiB assumed until a run measures it)',
      '3072 MiB assumed until a run measures it)',
    ]);
  });
});

describe('the number of places follows the weight of a place', () => {
  test('declared, measured or assumed, and never more than the cap nor fewer than one', () => {
    const kept = (
      placeMb: number,
      complete = true,
    ): { version: 2; placeMb: number; complete: boolean } => ({
      version: 2,
      placeMb,
      complete,
    });
    expect(compilerPlaceWeight({ declaredMb: 3_000, measured: kept(900) })).toEqual({
      mb: 3_000,
      source: 'declared',
    });
    /* A measured peak is taken with a quarter over it: the holds are sampled once a second. */
    expect(compilerPlaceWeight({ measured: kept(1_592) })).toEqual({
      mb: 1_990,
      source: 'measured',
      peakMb: 1_592,
    });
    expect(compilerPlaceWeight({ measured: kept(1_592, false) })).toEqual({
      mb: 1_990,
      source: 'measured-unfinished',
      peakMb: 1_592,
    });
    expect(compilerPlaceWeight({ measured: kept(40) })).toEqual({
      mb: 256,
      source: 'measured',
      peakMb: 40,
    });
    expect(compilerPlaceWeight({ measured: null })).toEqual({
      mb: 3_072,
      source: 'assumed',
    });
    const measured: CompilerPlaceWeight = { mb: 1_990, source: 'measured' };
    expect(decideCompilerPlaces(9_216, measured)).toBe(3);
    expect(decideCompilerPlaces(6_144, measured)).toBe(2);
    expect(decideCompilerPlaces(1_024, measured)).toBe(1);
    expect(decideCompilerPlaces(null, measured)).toBe(COMPILER_SLOT_COUNT);
    expect(
      describeCompilerPlaces({
        places: 2,
        memoryLimitMb: 6_144,
        weight: { ...measured, peakMb: 1_592 },
      }),
    ).toBe(
      '→ compiler places: 2 (envelope 6144 MiB, per place 1990 MiB measured by the last run, peak 1592 MiB + 25 %)',
    );
    expect(compilerSlotCount({ [COMPILER_SLOT_COUNT_ENVIRONMENT]: '2' })).toBe(2);
    expect(compilerSlotCount({ [COMPILER_SLOT_COUNT_ENVIRONMENT]: '9' })).toBe(
      COMPILER_SLOT_COUNT,
    );
    expect(compilerSlotCount({ [COMPILER_SLOT_COUNT_ENVIRONMENT]: 'two' })).toBe(
      COMPILER_SLOT_COUNT,
    );
    expect(
      parseRunArguments([
        '--label',
        'a',
        '--kind',
        'test',
        '--compiler-memory-mb',
        '2500',
        '--',
        'bun',
        'test',
      ]).compilerMemoryMb,
    ).toBe(2_500);
  });
});

testRequiring(process.getuid?.() === 0 ? null : 'root')(
  'a run started as root for another account hands it the places, so its processes and the privileged ones take the same',
  async () => {
    /*
     * The gates start as root and run their ordinary stages as the gate account and their native
     * lanes as root, in one scope. Each stage deciding its own places took the envelope once per
     * lane, four compilers in a scope that holds two; one set for the run must be open to both.
     */
    const owner = { uid: 65534, gid: 65534 };
    /* The run's own scratch, as the gates hand theirs to the gate account. */
    const shared = await tempRoot.under('/tmp', 'devkit-places-owner-');
    await chown(shared, owner.uid, owner.gid);
    await withRunCompilerPlaces(
      {
        environment: {},
        cwd: await tempRoot('places-owner-'),
        argv: ['gates', 'full'],
        memoryMb: 9216,
        readCgroupMemoryLimitMb: async () => null,
        report: () => {},
        within: { directory: shared, owner },
      },
      async (named) => {
        const places = named[COMPILER_SLOTS_ENVIRONMENT] ?? '';
        const weights = named[COMPILER_WEIGHT_LOG_ENVIRONMENT] ?? '';
        for (const handed of [places, weights])
          expect((await stat(handed)).uid).toBe(owner.uid);
        const unprivileged = runProcessSync(
          ['/bin/mkdir', path.join(places, 'slot-0')],
          '/',
          {
            ...owner,
            environment: { PATH: '/usr/bin:/bin' },
          },
        );
        expect(unprivileged.exitCode).toBe(0);
        const privileged = runProcessSync(
          ['/bin/mkdir', path.join(places, 'slot-1')],
          '/',
        );
        expect(privileged.exitCode).toBe(0);
      },
    );
  },
);
