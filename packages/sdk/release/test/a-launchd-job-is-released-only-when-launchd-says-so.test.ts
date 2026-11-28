import { expect, test } from 'bun:test';
import type { CapturedCommand } from '../src/engine/command.ts';
import {
  isLaunchdBootstrapTransitionRace,
  waitUntilLaunchdReleased,
} from '../src/supervisor/launchctl-stage.ts';

/*
 * `bootout` returns before launchd has let go of the job, and the installer waits for that before
 * it bootstraps the replacement. Released is what launchd says about the job: it holds no such
 * service. A question that timed out or failed says nothing, and is not a release.
 */

function controller(answers: Array<Pick<CapturedCommand, 'exitCode'>>) {
  let asked = 0;
  return {
    asked: () => asked,
    capture: async (): Promise<CapturedCommand> => {
      const answer = answers[Math.min(asked, answers.length - 1)];
      asked += 1;
      return { exitCode: answer?.exitCode ?? 1, stdout: '', stderr: '' };
    },
    sleep: async () => undefined,
  };
}

test('a job launchd no longer holds is released, as soon as launchd says so', async () => {
  const launchd = controller([{ exitCode: 0 }, { exitCode: 0 }, { exitCode: 113 }]);
  expect(await waitUntilLaunchdReleased(launchd, 'gui/501/com.example.job')).toBe(true);
  expect(launchd.asked()).toBe(3);
});

test('a question that failed for any other reason is not a release', async () => {
  for (const exitCode of [1, 5, 124]) {
    const launchd = controller([{ exitCode }]);
    expect(await waitUntilLaunchdReleased(launchd, 'gui/501/com.example.job')).toBe(
      false,
    );
    expect(launchd.asked()).toBe(100);
  }
});

test('a second bootstrap is owed only to the refusal of a job still being let go', () => {
  const refusal = {
    exitCode: 5,
    stdout: '',
    stderr: 'Bootstrap failed: 5: Input/output error',
  };
  expect(isLaunchdBootstrapTransitionRace(true, true, refusal)).toBe(true);
  /* Nothing was loaded before, or it was never released: the refusal is the answer. */
  expect(isLaunchdBootstrapTransitionRace(false, true, refusal)).toBe(false);
  expect(isLaunchdBootstrapTransitionRace(true, false, refusal)).toBe(false);
  expect(
    isLaunchdBootstrapTransitionRace(true, true, {
      ...refusal,
      stderr: 'Operation not permitted',
    }),
  ).toBe(false);
  expect(isLaunchdBootstrapTransitionRace(true, true, { ...refusal, exitCode: 1 })).toBe(
    false,
  );
});
