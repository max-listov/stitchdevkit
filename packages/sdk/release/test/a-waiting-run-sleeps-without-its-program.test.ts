import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  collectProcess,
  runProcess,
  spawnUnderTest,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import {
  NODE_RUN_ENVIRONMENT,
  NODE_RUN_QUEUE_ENVIRONMENT,
} from '../../src/node-run-environment.ts';
import { NODE_ROOT_ENVIRONMENT } from '../../src/node-target-root.ts';
import { RUN_PROGRESS_ENVIRONMENT } from '../../src/run-progress-contract.ts';
import { readRunWaiters } from '../src/run/admission-queue.ts';
import { readRunRest, runRestFile } from '../src/run/run-rest.ts';
import { loadLibc, type Rest, sleepInLine } from '../src/run/run-rest-program.ts';
import { stageRunQueue } from './fixtures/node-settings.ts';

/*
 * A waiting `devkit run` held 55 to 75 MB for the modules it had loaded, thirty of them 1.8 GB. It becomes a bare
 * Bun meanwhile, in the same process, and `devkit run` again when its turn is near.
 */

const tempRoot = temporaryRoots();
const DEVKIT = path.resolve(import.meta.dir, '../src/devkit-cli.ts');
const OWN = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const PLACE = { resource: null, holders: null };

describe('the program a waiting run is while it sleeps', () => {
  /** Starts it as `devkit run` does; what it becomes prints the state it was left. */
  async function sleeper(over: Partial<Rest['state']> = {}) {
    const root = await tempRoot('devkit-run-sleeper-');
    const restFile = path.join(root, 'rest.json');
    const rest: Rest = {
      state: {
        schema: 'run-rest-state/v1',
        stateRoot: root,
        waitId: OWN,
        leaseFd: 0,
        queuedAt: '2026-01-01T00:00:00.000Z',
        seconds: 600,
        extensionMs: 0,
        waitedMs: 5_000,
        saidMs: 5_000,
        scope: null,
        waits: [],
        mostWaits: 200,
        step: null,
        hidden: {},
        signal: null,
        ...over,
      },
      restFile,
      repeatFile: path.join(root, 'repeat.json'),
      stateFd: 0,
      leaseWas: 0,
      variable: 'LEFT',
      programs: [
        { path: path.join(root, 'removed'), argv: ['removed'] },
        {
          path: process.execPath,
          argv: [
            process.execPath,
            '-e',
            "const f=require('node:fs'),n=Number(process.env.LEFT);const b=Buffer.alloc(f.fstatSync(n).size);f.readSync(n,b,0,b.length,0);const s=JSON.parse(b.toString()),same=(d)=>{const {ino}=f.fstatSync(d);let c=0;for(let i=3;i<64;i+=1)try{if(f.fstatSync(i).ino===ino)c+=1}catch{}return c};console.log(JSON.stringify({...s,open:[same(n),same(s.leaseFd)],pid:process.pid,isBun:process.env.BUN_BE_BUN}))",
          ],
        },
      ],
      silentMs: 400,
      silentEachMs: 400,
      repeatMs: 60_000,
      lost: { message: 'lost', exitCode: 75 },
    };
    const said = path.join(root, 'said');
    let written = 0;
    const say = async (more: Record<string, unknown> = {}) => {
      written += 1;
      const draft = path.join(root, `draft-${written}`);
      await writeFile(
        draft,
        JSON.stringify({
          order: [OTHER, OWN],
          asleep: [{ waitId: OWN }],
          next: [OTHER],
          behindRaised: [],
          waitsOn: { all: PLACE, of: {} },
          written,
          ...more,
        }),
      );
      await rename(draft, restFile);
    };
    const start = () => {
      const file = path.join(root, 'state');
      const code = `const fs=process.getBuiltinModule('node:fs');const rest=${JSON.stringify(rest)};const {outliving}=(${loadLibc.toString()})();rest.stateFd=outliving(fs.openSync(${JSON.stringify(file)},'w+'));rest.leaseWas=outliving(fs.openSync(${JSON.stringify(file)}+'.lease','w+'));rest.state.leaseFd=outliving(rest.leaseWas);(${sleepInLine.toString()})(rest, ${loadLibc.toString()});console.log('asleep')`;
      const child = spawnUnderTest([process.execPath, '-e', code], {
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: Bun.file(said),
        env: { ...Bun.env, BUN_BE_BUN: '1' },
      });
      return {
        pid: child.pid,
        ended: collectProcess({ exited: child.exited, stdout: child.stdout }),
      };
    };
    const woken = async (ended: ReturnType<typeof collectProcess>) => {
      const { stdout } = await ended;
      const last = stdout.trim().split('\n').at(-1) ?? '';
      if (!last.startsWith('{'))
        throw new Error(`it did not wake: ${stdout}${await readFile(said, 'utf8')}`);
      return { left: JSON.parse(last) };
    };
    return { say, start, woken, rest, said };
  }

  test('wakes when it is named, in the same process, and leaves what it knew', async () => {
    const { say, start, woken } = await sleeper();
    await say();
    const { pid, ended } = start();
    const holders = [{ id: null, label: 'suite', project: null, deliveries: [] }];
    await say({ waitsOn: { all: { resource: null, holders }, of: {} } });
    await say({ next: [OWN], waitsOn: { all: { resource: null, holders }, of: {} } });
    const { left } = await woken(ended);
    expect(left).toMatchObject({ pid, waitId: OWN, signal: null, waits: [{ holders }] });
    expect(left.isBun).toBeUndefined();
    /* Every program before it had a copy of its own of the state and of the lock. */
    expect(left.open).toEqual([1, 1]);
    expect(left.waitedMs).toBeGreaterThan(5_000);
  });

  test('wakes when the others fall silent, the first sleeper before the rest', async () => {
    const first = await sleeper();
    const second = await sleeper();
    await first.say();
    await second.say({ asleep: [{ waitId: OTHER }, { waitId: OWN }] });
    const both = [first.start(), second.start()];
    const [early, late] = await Promise.all([
      first.woken(both[0]?.ended ?? Promise.reject(new Error('not started'))),
      second.woken(both[1]?.ended ?? Promise.reject(new Error('not started'))),
    ]);
    /* Its own four hundred milliseconds, and as many again for the one before it. */
    expect(early.left.waitedMs).toBeGreaterThan(5_380);
    expect(late.left.waitedMs).toBeGreaterThan(5_780);
  });

  test('wakes when its wait is over, later by the time it stood behind raised runs', async () => {
    const plain = await sleeper({ seconds: 5.2 });
    const raised = await sleeper({ seconds: 5.2 });
    await plain.say();
    await raised.say({ behindRaised: [OWN] });
    const [over, longer] = [plain.start(), raised.start()];
    const { left } = await plain.woken(over.ended);
    expect(left).toMatchObject({ extensionMs: 0 });
    expect(left.waitedMs).toBeGreaterThanOrEqual(5_200);
    await raised.say({ next: [OWN], behindRaised: [OWN] });
    const extended = (await raised.woken(longer.ended)).left;
    expect(extended.extensionMs).toBeGreaterThan(100);
  });

  test('wakes when another run took its place, and hands on the signal it was ended by', async () => {
    const replaced = await sleeper();
    await replaced.say();
    await writeFile(replaced.rest.repeatFile, JSON.stringify({ supersededBy: 7 }));
    const run = replaced.start();
    expect((await replaced.woken(run.ended)).left).toMatchObject({ signal: null });
    /* A signal before it listens would end the bare Bun: it is asleep once it has said when it waits. */
    const told = await sleeper({ saidMs: -60_000 });
    await told.say();
    const { pid, ended } = told.start();
    const said = () => readFile(told.said, 'utf8');
    await until(async () => (await said()).endsWith('\n'));
    expect(await said()).toBe(
      '→ waiting for a run place, 5 s of 600 s: number 2 of 2 in the line\n',
    );
    process.kill(pid, 'SIGTERM');
    expect((await told.woken(ended)).left).toMatchObject({ pid, signal: 'SIGTERM' });
  });
});

describe('devkit run in a line', () => {
  test.each(['a pipe', 'a file', 'its name'])(
    'runs the steps of a plan it is given by %s',
    async (given) => {
      const root = await tempRoot('devkit-run-plan-');
      await stageRunQueue(root, 1);
      const file = path.join(root, 'plan.json');
      const done = path.join(root, 'done');
      const steps = ['first', 'second'].map((name) => ({
        name,
        argv: ['sh', '-c', `echo ${name} >> ${done}`],
      }));
      const plan = JSON.stringify({ schema: 'run-step-plan/v1', steps });
      await writeFile(file, plan);
      const child = spawnUnderTest(
        [
          ...[process.execPath, '--no-env-file', DEVKIT, 'run', '--label', 'plan'],
          ...['--kind', 'test', '--plan', given === 'its name' ? file : '-'],
        ],
        {
          cwd: root,
          env: {
            ...Bun.env,
            [NODE_ROOT_ENVIRONMENT]: root,
            [NODE_RUN_ENVIRONMENT]: undefined,
            [NODE_RUN_QUEUE_ENVIRONMENT]: undefined,
            [RUN_PROGRESS_ENVIRONMENT]: undefined,
          },
          stdin: given === 'a pipe' ? new Blob([plan]) : Bun.file(file),
          stdout: 'pipe',
          stderr: 'pipe',
        },
      );
      const { exitCode, stderr } = await collectProcess(child);
      expect({ exitCode, stderr }).toMatchObject({ exitCode: 0 });
      expect(await readFile(done, 'utf8')).toBe('first\nsecond\n');
    },
  );

  test('sleeps without its program and comes back to its place, its step and its command', async () => {
    const root = await tempRoot('devkit-run-asleep-');
    const project = path.join(root, 'project');
    const go = path.join(root, 'go');
    const steps = path.join(root, 'steps.jsonl');
    await mkdir(project, { recursive: true });
    const stateRoot = await stageRunQueue(root, 1);
    /* A bare Bun would start what the settings of the project name. */
    await writeFile(path.join(project, 'bunfig.toml'), 'preload = ["./preload.ts"]\n');
    await writeFile(path.join(project, 'preload.ts'), "console.log('preloaded');\n");
    const environment = {
      ...Bun.env,
      [NODE_ROOT_ENVIRONMENT]: root,
      [NODE_RUN_ENVIRONMENT]: undefined,
      [NODE_RUN_QUEUE_ENVIRONMENT]: undefined,
      [RUN_PROGRESS_ENVIRONMENT]: undefined,
      NODE_ENV: undefined,
      STITCHKIT_STEPS: steps,
      TWO_LINES: 'one\ntwo',
    };
    const run = (label: string, script: string) => {
      const child = spawnUnderTest(
        [
          ...[process.execPath, '--config=/dev/null', '--no-env-file', DEVKIT, 'run'],
          ...['--label', label, '--kind', 'test', '--', 'sh', '-c', script],
        ],
        {
          cwd: project,
          env: environment,
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: 'pipe',
        },
      );
      return { child, ended: collectProcess(child) };
    };
    const holder = run('holder', `while [ ! -e ${go} ]; do sleep 0.05; done`);
    await until(
      async () =>
        (
          await Bun.file(path.join(stateRoot, 'run-admissions.json'))
            .text()
            .catch(() => '')
        ).includes('holder'),
      30_000,
    );
    const waiting = ['first', 'second', 'third', 'fourth'].map((label, index) =>
      run(label, `printf '%s' "$TWO_LINES"; exit ${index + 3}`),
    );
    const asleep = async () => (await readRunRest(stateRoot))?.asleep.length ?? 0;
    await until(async () => (await asleep()) === 3, 60_000);
    const pids = new Set(waiting.map(({ child }) => child.pid));
    const { waiters } = JSON.parse(
      await Bun.file(path.join(stateRoot, 'run-queue.json')).text(),
    );
    expect(new Set(waiters.map((one: { pid: number }) => one.pid))).toEqual(pids);
    /* Named without a place to have, they wake, ask and sleep again, each time with one open lock of the line. */
    const locksOf = async (pid: number) => {
      const { stdout } = await runProcess(['lsof', '-a', '-p', String(pid), '-Fn'], root);
      return stdout.split('\n').filter((line) => line.includes('waiter-lease-')).length;
    };
    const nameSleepers = async (isMarked: (takesShortPlace: boolean) => boolean) => {
      const rest = await readRunRest(stateRoot);
      if (rest === null) throw new Error('nobody sleeps');
      const { asleep } = rest;
      const named = asleep.filter((one) => isMarked(one.takesShortPlace));
      if (named.length === 0) return asleep.length === 3;
      if (named.every(({ waitId }) => rest.next.includes(waitId))) return false;
      const draft = path.join(root, 'rest-draft');
      const next = named.map(({ waitId }) => waitId);
      const marked = asleep.map((one) =>
        next.includes(one.waitId) ? { ...one, takesShortPlace: false } : one,
      );
      await writeFile(draft, JSON.stringify({ ...rest, asleep: marked, next }));
      await rename(draft, runRestFile(stateRoot));
      return false;
    };
    await nameSleepers(() => true);
    /* A run writes its own word over the mark only when it asks, so an unmarked one has been awake since. */
    await until(() => nameSleepers((takesShortPlace) => !takesShortPlace), 60_000);
    /* One that falls asleep at this moment has two for as long as it takes to become the other program. */
    await until(
      async () =>
        String(await Promise.all([...pids].map(locksOf))) === String([1, 1, 1, 1]),
      20_000,
    );
    /* At this moment it falls asleep, and a signal reaches it all the same. */
    const order =
      (await readRunRest(stateRoot))?.asleep.map(({ waitId }) => waitId) ?? [];
    const last = waiters.find((one: { waitId: string }) => one.waitId === order.at(-1));
    process.kill(last.pid, 'SIGTERM');
    const stopped = waiting.find(({ child }) => child.pid === last.pid);
    expect((await stopped?.ended)?.exitCode).toBe(143);
    await writeFile(go, '');
    expect((await holder.ended).exitCode).toBe(0);
    for (const [index, { child, ended }] of waiting.entries()) {
      if (child.pid === last.pid) continue;
      const { exitCode, stdout, stderr } = await ended;
      expect({ exitCode, stdout }).toEqual({ exitCode: index + 3, stdout: 'one\ntwo' });
      /* One wait, said once as it began, however late this machine began it: the program that woke goes on with it. */
      expect(stderr.match(/, \d s of 7200 s/gu)).toHaveLength(1);
    }
    const told = (await Bun.file(steps).text())
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    /* A signal in the moment the process has no program that listens ends it as it ends any other. */
    const states = Map.groupBy(
      told.filter(({ id }) => !told.some((one) => one.id === id && one.pid === last.pid)),
      ({ id }) => id,
    );
    expect([...states.values()].map((lines) => lines.map(({ state }) => state))).toEqual([
      ['running', 'succeeded'],
      ...[1, 2, 3].map(() => ['running', 'failed']),
    ]);
    expect(await readRunWaiters(stateRoot)).toEqual([]);
  });
});
