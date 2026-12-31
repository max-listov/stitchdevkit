import { describe, expect, test } from 'bun:test';
import { chmod, chown, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isProcessRunning } from 'stitchkit/process';
import {
  type HeldNodeRun,
  heldNodeRun,
} from '../packages/sdk/release/src/node/held-run.ts';
import {
  type NodeRunPlace,
  nodeRunHeadroomRefusal,
  takeNodeRunPlace,
} from '../packages/sdk/release/src/node/run-place-acquire.ts';
import { readRunAdmissions } from '../packages/sdk/release/src/run/admission-registry.ts';
import { writeNodeSettings } from '../packages/sdk/release/test/fixtures/node-settings.ts';
import { NODE_RUN_ENVIRONMENT } from '../packages/sdk/src/node-run-environment.ts';
import {
  enterGateRun,
  GATE_WAIT_ENVIRONMENT,
  gateRunWait,
} from '../scripts/gate-run-admission.ts';
import type { ScopeMemoryVerdict } from '../scripts/gate-scope-memory.ts';
import { GATE_STAGES } from '../scripts/gate-stages.ts';
import { AVAILABLE_RUN_MANAGER } from './fixtures/available-run-manager.ts';
import { testRequiring } from './fixtures/native-required.ts';
import {
  collectProcess,
  requireProcess,
  runProcess,
  spawnUnderTest,
} from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';
import { until } from './fixtures/until.ts';

const tempRoot = temporaryRoots();
const REPOSITORY = path.resolve(import.meta.dir, '..');

/*
 * The stage `test` of `bun run gates` was admitted, checked against the memory the machine had
 * left and run in a scope that is stopped on every exit; the two stages after it were not, and
 * together they are a third of the gate's time. A run is now one place taken once, and every
 * entry point of a stage goes through `enterGateRun`.
 */
/*
 * The environment a fixture process starts with: this process's own, without the name of the
 * run this test may itself be inside. Under `bun run gates` the test runs in a run's scope with
 * that name exported, and a fixture that inherited it would find itself "already admitted" and
 * take nothing, which is the opposite of what it exists to show.
 */
function environmentOutsideAnyRun(): Record<string, string | undefined> {
  const { [NODE_RUN_ENVIRONMENT]: _outer, ...rest } = Bun.env;
  return rest;
}

const HELD: HeldNodeRun = {
  unit: 'devkit-run-0123456789ab.scope',
  manager: 'system',
  scratchBytes: 1024,
  cpuPercent: 1000,
};
const GRANTED_CGROUP = `/system.slice/${HELD.unit}`;

describe('a process knows the run it was admitted to by the variable and proves it by its cgroup', () => {
  const marker = { [NODE_RUN_ENVIRONMENT]: JSON.stringify(HELD) };

  test('the variable and a cgroup that ends in the named scope is the run', () => {
    expect(heldNodeRun(marker, GRANTED_CGROUP)).toEqual(HELD);
  });

  test('a variable inherited by a process outside that scope holds nothing', () => {
    expect(heldNodeRun(marker, '/user.slice/session-3.scope')).toBeNull();
    expect(heldNodeRun(marker, null)).toBeNull();
  });

  test('no variable is no run, and one that does not parse is refused rather than read as no run', () => {
    expect(heldNodeRun({}, GRANTED_CGROUP)).toBeNull();
    expect(() => heldNodeRun({ [NODE_RUN_ENVIRONMENT]: '{' }, GRANTED_CGROUP)).toThrow();
    expect(() =>
      heldNodeRun({ [NODE_RUN_ENVIRONMENT]: '{"unit":"x"}' }, GRANTED_CGROUP),
    ).toThrow();
  });
});

function recordingRun(input: {
  acquisition: NodeRunPlace;
  held?: HeldNodeRun | null;
  exitCode?: number;
  fails?: boolean;
  memory?: ScopeMemoryVerdict;
}) {
  const events: string[] = [];
  const memoryAsked: string[] = [];
  const reported: string[] = [];
  const executed: Array<{ argv: readonly string[]; marker: unknown }> = [];
  const stopped: string[] = [];
  const acquisition: NodeRunPlace =
    input.acquisition.status === 'granted'
      ? {
          ...input.acquisition,
          release: async () => {
            events.push('release');
          },
        }
      : input.acquisition;
  return {
    events,
    executed,
    stopped,
    enter: async () =>
      enterGateRun({
        label: 'fixture',
        script: '/repo/scripts/stage.ts',
        run: async (held, environment) => {
          events.push(held === null ? 'run:unmanaged' : `run:${held.unit}`);
          if (
            held === null &&
            typeof environment === 'object' &&
            environment.declared.DEVKIT_NAMED_RUN !== undefined
          )
            events.push('run:named-parent');
          return 0;
        },
        deps: {
          ...(acquisition.status === 'unmanaged'
            ? { namedRunDirectory: path.join(await tempRoot('test-gate-run-'), 'named') }
            : {}),
          held: () => input.held ?? null,
          acquire: async () => {
            events.push('acquire');
            return acquisition;
          },
          execute: async (argv, environment) => {
            events.push('execute');
            executed.push({
              argv,
              marker:
                typeof environment === 'object'
                  ? environment.declared[NODE_RUN_ENVIRONMENT]
                  : undefined,
            });
            if (input.fails) throw new Error('the stage tree died');
            return input.exitCode ?? 0;
          },
          stop: async (scope) => {
            stopped.push(scope.unit);
            return { status: 'stopped', unit: scope.unit };
          },
          scopeMemory: async (scope) => {
            memoryAsked.push(scope.unit);
            return input.memory ?? { status: 'within-limit' };
          },
          report: (line) => reported.push(line),
        },
      }),
    memoryAsked,
    reported,
  };
}

const GRANTED: Extract<NodeRunPlace, { status: 'granted' }> = {
  status: 'granted',
  held: HELD,
  wrapper: ['systemd-run', '--scope', '--'],
  memoryMb: 7168,
  release: async () => {},
};

describe('a run takes its place once, opens its scope once and gives both back on every outcome', () => {
  test('outside a run: one acquisition, one scope for the whole command, and the code of the command', async () => {
    const run = recordingRun({ acquisition: GRANTED, exitCode: 3 });
    expect(await run.enter()).toBe(3);
    expect(run.events).toEqual(['acquire', 'execute', 'release']);
    expect(run.executed).toHaveLength(1);
    expect(run.executed[0]?.argv.slice(0, 3)).toEqual(['systemd-run', '--scope', '--']);
    expect(run.executed[0]?.argv.slice(-1)).toEqual(['/repo/scripts/stage.ts']);
    expect(JSON.parse(String(run.executed[0]?.marker))).toEqual(HELD);
    expect(run.stopped).toEqual([HELD.unit]);
  });

  test('inside a run: nothing is acquired, nothing is opened, and the work runs at once', async () => {
    const run = recordingRun({ acquisition: GRANTED, held: HELD });
    expect(await run.enter()).toBe(0);
    expect(run.events).toEqual([`run:${HELD.unit}`]);
    expect(run.stopped).toEqual([]);
  });

  test('a command that dies: the place is given back, the scope is stopped and the failure arrives', async () => {
    const run = recordingRun({ acquisition: GRANTED, fails: true });
    await expect(run.enter()).rejects.toThrow('the stage tree died');
    expect(run.events).toEqual(['acquire', 'execute', 'release']);
    expect(run.stopped).toEqual([HELD.unit]);
  });

  test('a scope the run was started inside belongs to whoever opened it and is not stopped from here', async () => {
    const run = recordingRun({ acquisition: { ...GRANTED, wrapper: [] } });
    expect(await run.enter()).toBe(0);
    expect(run.executed[0]?.argv).toHaveLength(2);
    expect(run.events).toEqual(['acquire', 'execute', 'release']);
    expect(run.stopped).toEqual([]);
  });

  test('a refusal starts nothing and says why', async () => {
    const run = recordingRun({
      acquisition: {
        status: 'refused',
        message: 'release-headroom-insufficient: fixture',
      },
    });
    expect(await run.enter()).toBe(1);
    expect(run.events).toEqual(['acquire']);
  });

  test('a node that declares no envelope runs the work as it always did', async () => {
    const run = recordingRun({ acquisition: { status: 'unmanaged' } });
    expect(await run.enter()).toBe(0);
    expect(run.events).toEqual(['acquire', 'run:unmanaged', 'run:named-parent']);
  });
});

describe('a run its scope stopped for memory says so after its own output', () => {
  const OUT_OF_MEMORY: ScopeMemoryVerdict = {
    status: 'out-of-memory',
    kills: [{ task: 'tsc', pid: 4242, limitedCgroup: `/system.slice/${HELD.unit}` }],
    systemdRecords: 1,
  };

  test('a run that ended by SIGTERM in a scope the kernel ran out of memory: the line names the scope, its limit and the killed process, and the code is kept', async () => {
    const run = recordingRun({
      acquisition: GRANTED,
      exitCode: 143,
      memory: OUT_OF_MEMORY,
    });
    expect(await run.enter()).toBe(143);
    expect(run.memoryAsked).toEqual([HELD.unit]);
    expect(run.reported).toHaveLength(1);
    expect(run.reported[0]).toStartWith(
      `gate-scope-out-of-memory: ${HELD.unit} reached its memory limit of 7168 MiB; the kernel killed 1 process (tsc pid 4242) in it`,
    );
    expect(run.stopped).toEqual([HELD.unit]);
  });

  test('a run that failed within its limit adds nothing, and one that passed asks nothing', async () => {
    const failed = recordingRun({ acquisition: GRANTED, exitCode: 3 });
    expect(await failed.enter()).toBe(3);
    expect(failed.memoryAsked).toEqual([HELD.unit]);
    expect(failed.reported).toEqual([]);
    const passed = recordingRun({ acquisition: GRANTED, memory: OUT_OF_MEMORY });
    expect(await passed.enter()).toBe(0);
    expect(passed.memoryAsked).toEqual([]);
  });

  test('a run inside a scope someone else opened leaves the question to whoever opened it', async () => {
    const run = recordingRun({
      acquisition: { ...GRANTED, wrapper: [] },
      exitCode: 143,
      memory: OUT_OF_MEMORY,
    });
    expect(await run.enter()).toBe(143);
    expect(run.memoryAsked).toEqual([]);
    expect(run.reported).toEqual([]);
  });
});

describe('every entry point of a gate stage takes its place through the one mechanism', () => {
  const ENTRY_POINTS = [
    'scripts/gates.ts',
    'scripts/coverage-floor.ts',
    'scripts/runtime-generation-conformance.ts',
    'scripts/mixed-generation-conformance.ts',
  ];

  test('each enters through enterGateRun and none asks the node for a place itself', async () => {
    for (const file of ENTRY_POINTS) {
      const source = await readFile(path.join(REPOSITORY, file), 'utf8');
      expect(source, file).toContain('enterGateRun(');
      for (const own of ['nodeRunAdmission', 'nodeRunEnvelope', 'measureReleaseHeadroom'])
        expect(source, `${file} ${own}`).not.toContain(own);
    }
  });

  test('the stages that cost the most are among the stages one run holds', () => {
    const names = GATE_STAGES.map((stage) => stage.name);
    expect(names).toEqual(expect.arrayContaining(['test', 'test:conformance']));
    expect(names).toContain('test:runtime-generations');
  });

  test('a run inside the scope the release opened is not measured again; one it opens is', async () => {
    const short = 'release-headroom-insufficient: fixture';
    let measured = 0;
    const measure = async () => {
      measured += 1;
      return short;
    };
    expect(await nodeRunHeadroomRefusal({ wrapper: [] }, measure)).toBeNull();
    expect(measured).toBe(0);
    expect(await nodeRunHeadroomRefusal({ wrapper: ['systemd-run'] }, measure)).toBe(
      short,
    );
    expect(measured).toBe(1);
  });

  test('a node that declares nothing grants nothing, with no admission to hold', async () => {
    const root = await tempRoot('devkit-gate-no-node-');
    const { exitCode, stdout } = await runProcess(
      [
        process.execPath,
        '-e',
        `import { takeNodeRunPlace } from ${JSON.stringify(path.join(REPOSITORY, 'packages/sdk/release/src/node/run-place-acquire.ts'))};console.log(JSON.stringify(await takeNodeRunPlace({ label: 'fixture' })));`,
      ],
      process.cwd(),
      { environmentWith: { DEVKIT_NODE_ROOT: root } },
    );
    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout.trim().split('\n').at(-1) ?? '')).toEqual({
      status: 'unmanaged',
    });
    expect(typeof takeNodeRunPlace).toBe('function');
  });
});

/*
 * The real thing, on a host that places a scope in a system slice: `bun scripts/gates.ts`
 * run over a project whose stages are the stage names of the gate, each recording the cgroup
 * it ran in. The stage `test:runtime-generations` is the one that is killed, and it starts a
 * detached daemon, which is what leaked when only the suite was in a scope.
 */
const MISSING_SYSTEM_MANAGER =
  AVAILABLE_RUN_MANAGER === 'system'
    ? null
    : 'a system manager that places a transient scope (root and systemd)';
const managedTest = testRequiring(MISSING_SYSTEM_MANAGER);

const STAGE_SCRIPT = [
  "import { mkdirSync } from 'node:fs';",
  'const name = Bun.argv[2] ?? "";',
  'const dir = Bun.env.GATE_FIXTURE_DIR ?? "";',
  'mkdirSync(dir, { recursive: true });',
  'await Bun.write(dir + "/" + name + ".cgroup", await Bun.file("/proc/self/cgroup").text());',
  'if (name === "test:runtime-generations" && Bun.env.GATE_FIXTURE_HOLD) {',
  '  const daemon = Bun.spawn(["bun", "-e", "setInterval(() => {}, 1000)"], { detached: true, stdout: "ignore", stderr: "ignore" });',
  '  daemon.unref();',
  '  await Bun.write(dir + "/daemon.pid", String(daemon.pid));',
  '  await Bun.sleep(120_000);',
  '}',
  '',
].join('\n');

async function fixtureNode(base: string) {
  const nodeRoot = path.join(base, 'node');
  const etc = path.join(nodeRoot, 'etc/stitchdevkit');
  const admissionRoot = path.join(base, 'admissions');
  await mkdir(etc, { recursive: true });
  await mkdir(admissionRoot);
  await writeFile(
    path.join(etc, 'profile.json'),
    JSON.stringify({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'gate-fixture',
      environment: 'production',
      stateRoot: path.join(base, 'state'),
    }),
  );
  await writeNodeSettings(etc, {
    'run-budget': { memoryMb: 256, cpuPercent: 100, scratchMb: 8 },
    places: 4,
    /* The load of the real machine is not the subject. */
    'load-limit': 0,
    'queue-folder': admissionRoot,
    'run-slice': { slice: 'system.slice' },
  });
  return { nodeRoot, admissionRoot };
}

/*
 * The account the stages of the fixture run as: one every Linux node has, whose primary group is
 * not named after it (`nobody` is in `nogroup`), so the hand-over of the scratch is proven by ids.
 */
const STAGE_ACCOUNT = { name: 'nobody', uid: 65534, gid: 65534 };

async function fixtureProject(base: string): Promise<string> {
  const project = path.join(base, 'project');
  await mkdir(path.join(project, 'packages/sdk/release'), { recursive: true });
  /*
   * Named relative to the package a stage runs in, so a stage reads the snapshot's copy of the
   * script, which the stage account owns, and not the checkout's.
   */
  const stage = (name: string, up = '') => `bun ${up}stage.ts ${name}`;
  const rootStages = GATE_STAGES.filter((entry) => !entry.argv.includes('--cwd'));
  await writeFile(
    path.join(project, 'package.json'),
    JSON.stringify({
      scripts: {
        ...Object.fromEntries(rootStages.map((entry) => [entry.name, stage(entry.name)])),
        /* The format preflight the run asks before it copies anything; this project is formatted. */
        'lint:format': 'true',
      },
    }),
  );
  await writeFile(
    path.join(project, 'packages/sdk/release/package.json'),
    JSON.stringify({
      scripts: { 'test:conformance': stage('test:conformance', '../../../') },
    }),
  );
  await writeFile(path.join(project, 'stage.ts'), STAGE_SCRIPT);
  /* A checkout, as the gates prove one: they snapshot its files and install its lockfile. */
  await requireProcess([process.execPath, 'install'], project);
  await requireProcess(['git', 'init', '-q', '-b', 'main'], project);
  await requireProcess(['git', 'add', '.'], project);
  await requireProcess(
    [
      'git',
      '-c',
      'user.name=f',
      '-c',
      'user.email=f@example.invalid',
      'commit',
      '-qm',
      'fixture',
    ],
    project,
  );
  return project;
}

/*
 * The gate is started as root from a developer account (`SUDO_USER`), the way a node without a
 * release owner runs it, so its ordinary stages run as that account. Everything that account
 * reaches lies under `/tmp` in directories it may enter: the run's own temporary directory is
 * root's alone, and the run's scratch is taken under `TMPDIR`.
 */
async function startGates(hold: boolean) {
  const base = await tempRoot.under('/tmp', 'devkit-gate-run-');
  await chmod(base, 0o755);
  const { nodeRoot, admissionRoot } = await fixtureNode(base);
  const project = await fixtureProject(base);
  const records = path.join(base, 'records');
  await mkdir(records);
  await chown(records, STAGE_ACCOUNT.uid, STAGE_ACCOUNT.gid);
  const gate = spawnUnderTest(['bun', path.join(REPOSITORY, 'scripts/gates.ts')], {
    cwd: project,
    env: {
      ...environmentOutsideAnyRun(),
      SUDO_USER: STAGE_ACCOUNT.name,
      TMPDIR: base,
      DEVKIT_NODE_ROOT: nodeRoot,
      GATE_FIXTURE_DIR: records,
      ...(hold ? { GATE_FIXTURE_HOLD: '1' } : {}),
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return { gate, records, admissionRoot };
}

function scopeOf(cgroup: string): string | null {
  return /\/(devkit-run-[0-9a-f]{12}\.scope)$/m.exec(cgroup)?.[1] ?? null;
}

async function unitState(unit: string): Promise<string> {
  const { stdout } = await runProcess(
    ['systemctl', '--system', 'show', unit, '--property=LoadState,ActiveState'],
    process.cwd(),
  );
  return stdout.split('\n').join(' ');
}

async function cgls(unit: string): Promise<string> {
  return (
    await runProcess(['systemd-cgls', '--no-pager', '--unit', unit], process.cwd(), {
      exact: true,
    })
  ).stdout;
}

describe('a stage entered alone takes the same place for itself', () => {
  managedTest(
    'its work runs in a devkit run scope with one admission held, both gone after it',
    async () => {
      const base = await tempRoot('devkit-gate-stage-');
      const { nodeRoot, admissionRoot } = await fixtureNode(base);
      const records = path.join(base, 'records');
      const entry = path.join(base, 'entry.ts');
      await writeFile(
        entry,
        [
          `import { enterGateRun } from ${JSON.stringify(path.join(REPOSITORY, 'scripts/gate-run-admission.ts'))};`,
          `import { readRunAdmissions } from ${JSON.stringify(path.join(REPOSITORY, 'packages/sdk/release/src/run/admission-registry.ts'))};`,
          'process.exit(',
          "  await enterGateRun({ label: 'fixture-stage', script: import.meta.path, run: async () => {",
          '    const cgroup = await Bun.file("/proc/self/cgroup").text();',
          '    const held = (await readRunAdmissions(Bun.env.GATE_FIXTURE_ADMISSIONS ?? "")).admissions;',
          '    await Bun.write(Bun.env.GATE_FIXTURE_OUT ?? "", JSON.stringify({ cgroup, held: held.map((entry) => entry.label) }));',
          '    return 0;',
          '  } }),',
          ');',
          '',
        ].join('\n'),
      );
      const { exitCode, stdout, stderr } = await runProcess(['bun', entry], REPOSITORY, {
        environmentWith: {
          [NODE_RUN_ENVIRONMENT]: undefined,
          DEVKIT_NODE_ROOT: nodeRoot,
          GATE_FIXTURE_ADMISSIONS: admissionRoot,
          GATE_FIXTURE_OUT: records,
        },
        timeoutMs: 115_000,
      });
      expect(exitCode, `${stdout}\n${stderr}`).toBe(0);
      const seen = JSON.parse(await readFile(records, 'utf8'));
      const unit = scopeOf(seen.cgroup);
      expect(unit).toMatch(/^devkit-run-[0-9a-f]{12}\.scope$/);
      expect(seen.held).toEqual(['fixture-stage']);
      expect((await readRunAdmissions(admissionRoot)).admissions).toEqual([]);
      expect(await unitState(String(unit))).toContain('LoadState=not-found');
    },
    120_000,
  );
});

describe('the whole of bun run gates is one run in one scope', () => {
  managedTest(
    'a green run: every stage ran in the same devkit run scope, one place was taken, and nothing is left',
    async () => {
      const { gate, records, admissionRoot } = await startGates(false);
      const { exitCode, stdout, stderr } = await collectProcess(gate);
      expect(exitCode, `${stdout}\n${stderr}`).toBe(0);
      const scopes = new Set<string | null>();
      for (const entry of GATE_STAGES)
        scopes.add(
          scopeOf(await readFile(path.join(records, `${entry.name}.cgroup`), 'utf8')),
        );
      /* Positive control: the scope exists and is a run scope, so "the same" is not "none". */
      expect(scopes.size).toBe(1);
      const [unit] = [...scopes];
      expect(unit).toMatch(/^devkit-run-[0-9a-f]{12}\.scope$/);
      /* The place was taken once for all the stages, not once per stage. */
      expect(stdout.match(/admitted: /g)).toHaveLength(1);
      expect(stdout.match(/run envelope|bounded/gi)?.length ?? 0).toBeGreaterThan(0);
      expect(stdout).toContain('test:runtime-generations');
      expect((await readRunAdmissions(admissionRoot)).admissions).toEqual([]);
      expect(await unitState(String(unit))).toContain('LoadState=not-found');
    },
    180_000,
  );

  managedTest(
    'killed on test:runtime-generations: the scope lists the stage and its daemon while it runs, and neither is left after',
    async () => {
      const { gate, records, admissionRoot } = await startGates(true);
      const pidFile = path.join(records, 'daemon.pid');
      await until(
        async () => (await readFile(pidFile, 'utf8').catch(() => '')) !== '',
        120_000,
        'the held stage published its daemon pid',
      );
      const daemon = Number((await readFile(pidFile, 'utf8')).trim());
      try {
        const unit = scopeOf(
          await readFile(path.join(records, 'test:runtime-generations.cgroup'), 'utf8'),
        );
        expect(unit).not.toBeNull();
        /*
         * Every stage that ran so far, and the daemon, are in that one scope: the stages of the
         * waves before the held one, and its siblings, which started with it. The stages of the
         * waves after it have not started, and a stage that did start is not looked for in a
         * record it has not written yet.
         */
        const heldWave = GATE_STAGES.find(
          (entry) => entry.name === 'test:runtime-generations',
        )?.wave;
        expect(heldWave).toBeNumber();
        const started = GATE_STAGES.filter((entry) => entry.wave <= Number(heldWave));
        expect(started.length).toBeLessThan(GATE_STAGES.length);
        await until(
          async () =>
            (
              await Promise.all(
                started.map((entry) =>
                  Bun.file(path.join(records, `${entry.name}.cgroup`)).exists(),
                ),
              )
            ).every(Boolean),
          30_000,
          'every stage up to the held one recorded its scope',
        );
        for (const entry of started)
          expect(
            scopeOf(await readFile(path.join(records, `${entry.name}.cgroup`), 'utf8')),
            entry.name,
          ).toBe(unit);
        for (const entry of GATE_STAGES.filter((later) => later.wave > Number(heldWave)))
          expect(
            await Bun.file(path.join(records, `${entry.name}.cgroup`)).exists(),
            entry.name,
          ).toBe(false);
        const daemonCgroup = await readFile(`/proc/${daemon}/cgroup`, 'utf8');
        expect(scopeOf(daemonCgroup)).toBe(unit);
        expect(await cgls(String(unit))).toContain(String(daemon));
        expect(await unitState(String(unit))).toContain('ActiveState=active');
        expect((await readRunAdmissions(admissionRoot)).admissions).toHaveLength(1);

        gate.kill('SIGTERM');
        await gate.exited;

        await until(
          () => !isProcessRunning(daemon),
          10_000,
          'the daemon outlived the run',
        );
        expect(await unitState(String(unit))).toContain('LoadState=not-found');
        expect((await readRunAdmissions(admissionRoot)).admissions).toEqual([]);
      } finally {
        if (isProcessRunning(daemon)) process.kill(daemon, 'SIGKILL');
      }
    },
    240_000,
  );
});

describe('a gate run stands in line for the place', () => {
  test('the variable is a whole number of seconds, its absence is the default line, and 0 refuses at once', () => {
    expect(gateRunWait({})).toBeUndefined();
    expect(gateRunWait({ [GATE_WAIT_ENVIRONMENT]: '' })).toBeUndefined();
    expect(gateRunWait({ [GATE_WAIT_ENVIRONMENT]: '900' })).toEqual({ seconds: 900 });
    expect(gateRunWait({ [GATE_WAIT_ENVIRONMENT]: '0' })).toEqual({ seconds: 0 });
    for (const refused of ['soon', '-5', '1.5'])
      expect(() => gateRunWait({ [GATE_WAIT_ENVIRONMENT]: refused })).toThrow(
        'gate-wait-invalid',
      );
  });
});
