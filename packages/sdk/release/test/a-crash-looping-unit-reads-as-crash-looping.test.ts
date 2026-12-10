import { expect, test } from 'bun:test';
import { devStandObservationState } from '../src/host-apps/dev-stand-observation.ts';
import { incidentOf, stateOf } from '../src/host-apps/row-projection.ts';
import { systemdObservation } from '../src/host-apps/systemd-observation.ts';
import { CRASH_LOOP_RESTARTS } from '../src/supervisor/systemd-unit-lifecycle.ts';

/*
 * A unit whose process keeps exiting under `Restart=` spends nearly all its time in
 * `ActiveState=activating` with a restart pending, and only moments in `running` (where systemd
 * has already reset `Result=success`). Sampled on systemd 259 every 250 ms for 10 s, a unit that
 * exits 3 after 0.3 s under `RestartSec=1s`, `RestartSteps=3`: 32 samples `auto-restart`, one
 * `auto-restart-queued`, seven `running`. Reading the waiting as "starting" called a crash loop a
 * process that was coming up; a unit that failed once and is waiting is `failed`, one that keeps
 * failing is `crash-looping`.
 */
function waiting(
  subState: string,
  restarts: number,
  delays: { next: string; ceiling: string } = { next: '5s', ceiling: '1min' },
) {
  return systemdObservation(
    'api.service',
    new Map([
      ['LoadState', ['loaded']],
      ['ActiveState', ['activating']],
      ['SubState', [subState]],
      ['Result', ['exit-code']],
      ['NRestarts', [String(restarts)]],
      ['RestartUSecNext', [delays.next]],
      ['RestartMaxDelayUSec', [delays.ceiling]],
    ]),
  );
}

for (const subState of [
  'auto-restart',
  'auto-restart-queued',
  'dead-before-auto-restart',
  'failed-before-auto-restart',
]) {
  test(`a unit waiting to restart (${subState}) once reads as failed, again and again as crash-looping`, () => {
    const once = waiting(subState, 1);
    expect(stateOf(once)).toBe('failed');
    expect(incidentOf(once, undefined)).toBe('exit-code/restarting');
    expect(devStandObservationState(once)).toEqual({
      state: 'failed',
      incident: 'exit-code/restarting',
      restarts: 1,
    });

    const looping = waiting(subState, CRASH_LOOP_RESTARTS);
    expect(stateOf(looping)).toBe('crash-looping');
    expect(incidentOf(looping, undefined)).toBe('exit-code/restarting');
    expect(devStandObservationState(looping)).toEqual({
      state: 'crash-looping',
      incident: 'exit-code/restarting',
      restarts: CRASH_LOOP_RESTARTS,
    });
  });
}

test('the second automatic restart still reads as failed and the third as crash-looping', () => {
  /* Literal counts on purpose: the threshold is the documented contract, so moving it reddens here. */
  expect(stateOf(waiting('auto-restart', 2))).toBe('failed');
  expect(stateOf(waiting('auto-restart', 3))).toBe('crash-looping');
  expect(devStandObservationState(waiting('auto-restart', 2)).state).toBe('failed');
  expect(devStandObservationState(waiting('auto-restart', 3)).state).toBe(
    'crash-looping',
  );
});

test('a delay already at the ceiling of the backoff is a crash loop, however few restarts were counted', () => {
  const atCeiling = waiting('auto-restart', 1, { next: '1min', ceiling: '1min' });
  expect(stateOf(atCeiling)).toBe('crash-looping');
  expect(devStandObservationState(atCeiling).state).toBe('crash-looping');
  /* Without a ceiling (`RestartSteps=0`, infinity) the delay says nothing. */
  const unbounded = waiting('auto-restart', 1, { next: '5s', ceiling: 'infinity' });
  expect(stateOf(unbounded)).toBe('failed');
});

test('a unit running after its restarts is running: the count alone is not a crash loop', () => {
  const observation = systemdObservation(
    'api.service',
    new Map([
      ['LoadState', ['loaded']],
      ['ActiveState', ['active']],
      ['SubState', ['running']],
      ['Result', ['success']],
      ['NRestarts', [String(CRASH_LOOP_RESTARTS + 2)]],
    ]),
  );
  expect(stateOf(observation)).toBe('running');
});

test('a unit that is starting for the first time is still starting', () => {
  const observation = systemdObservation(
    'api.service',
    new Map([
      ['LoadState', ['loaded']],
      ['ActiveState', ['activating']],
      ['SubState', ['start']],
      ['Result', ['success']],
      ['NRestarts', ['0']],
    ]),
  );
  expect(stateOf(observation)).toBe('starting');
  expect(incidentOf(observation, undefined)).toBeNull();
  expect(devStandObservationState(observation).state).toBe('starting');
});
