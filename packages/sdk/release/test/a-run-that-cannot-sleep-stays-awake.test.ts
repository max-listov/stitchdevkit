import { expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { begunStep, continueStep, STEPS_ENVIRONMENT } from '../src/cli/step-continued.ts';
import { commandRest } from '../src/node/command-rest.ts';
import { ResumedRestSchema } from '../src/run/run-rest-state.ts';

/* Sleep saves memory and nothing else, so a run that cannot have it waits as every run did before. */

const tempRoot = temporaryRoots();
const WAIT_ID = '11111111-1111-4111-8111-111111111111';

test('a run whose lock cannot go on with it says so once and does not try again', async () => {
  const stateRoot = await tempRoot('devkit-no-rest-');
  const rest = await commandRest(['run']);
  expect(rest.resumed).toBeNull();
  const said: string[] = [];
  const wait = {
    waitId: WAIT_ID,
    seconds: 60,
    extensionMs: 0,
    waitedMs: 0,
    saidMs: 0,
    scope: null,
    waits: [],
  };
  /* No file is open under this number, so the system refuses the copy before anything is replaced. */
  const lease = { stateRoot, fd: -1, release: async () => {} };
  const say = (line: string) => said.push(line);
  await rest.sleep(wait, lease, say, undefined);
  await rest.sleep(wait, lease, say, undefined);
  expect(said).toEqual([
    '→ this run waits with its whole program: Error: descriptor-not-copied',
  ]);
});

test('the state a run leaves itself is refused when it is not whole', () => {
  const state = {
    schema: 'run-rest-state/v1',
    stateRoot: '/queue',
    waitId: WAIT_ID,
    leaseFd: 7,
    queuedAt: '2026-01-01T00:00:00.000Z',
    seconds: 60,
    extensionMs: 0,
    waitedMs: 0,
    saidMs: 0,
    scope: null,
    waits: [],
    mostWaits: 200,
    step: null,
    hidden: {},
    signal: null,
  };
  expect(ResumedRestSchema.safeParse(state).success).toBe(true);
  expect(ResumedRestSchema.safeParse({ ...state, waitId: 'x' }).success).toBe(false);
  expect(ResumedRestSchema.safeParse({ ...state, signal: 'SIGKILL' }).success).toBe(
    false,
  );
});

test('the step to go on with is the last this process has begun', async () => {
  const file = path.join(await tempRoot('devkit-steps-'), 'steps.jsonl');
  const at = '2026-01-01T00:00:00.000Z';
  const line = (id: string, pid: number, more = {}) =>
    JSON.stringify({ id, at, state: 'running', program: 'devkit', pid, ...more });
  await writeFile(
    file,
    [
      line('earlier', process.pid),
      line('own', process.pid),
      line('of another process', 1),
      line('of another program', process.pid, { program: 'other' }),
      'not a line',
      '',
    ].join('\n'),
  );
  expect(begunStep({ [STEPS_ENVIRONMENT]: file })).toEqual({ id: 'own', at });
  expect(begunStep({ [STEPS_ENVIRONMENT]: `${file}.absent` })).toBeNull();
  expect(begunStep({})).toBeNull();
  /* Nobody asked to be told, so there is nothing to write aside. */
  let opened = 0;
  continueStep({ id: 'own', at }, {}, () => {
    opened += 1;
    return null;
  });
  expect(opened).toBe(1);
});
