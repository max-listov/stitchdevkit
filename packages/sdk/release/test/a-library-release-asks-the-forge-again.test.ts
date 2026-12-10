import { describe, expect, test } from 'bun:test';
import { absentPath, temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { CommandBoundError } from '../../src/command-error.ts';
import {
  captureIdempotentGh,
  type ReleaseCommands,
  type ReleaseContext,
} from '../src/library/commands.ts';
import { releaseOnGithub } from '../src/library/forge-stages.ts';
import { runReadOnlyGhApi } from '../src/transports/workflow-run-query.ts';

const temp = temporaryRoots();

/*
 * A release reads and downloads from the forge many times, and a transport failure of one read
 * used to stop it, to be started again by hand. An idempotent `gh` call is asked again after a
 * transient failure, by the rule a workflow-run query follows; a permanent one stops at once.
 * The texts are what `gh` 2.106.1 prints: a name that does not resolve is `error connecting to
 * <host>` and the hint, whether the failure lasts or not; the resolver's own words come only
 * under `GH_DEBUG`.
 */
const GH_DNS =
  'error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com';
const GH_DNS_DEBUG =
  'error connecting to no-such-host.invalid\nlookup no-such-host.invalid on 127.0.0.53:53: no such host\ncheck your internet connection or https://githubstatus.com';
const GH_REFUSED =
  'Get "https://127.0.0.1:1/api/v3/user": dial tcp 127.0.0.1:1: connect: connection refused';
const GH_UNAUTHORISED = 'gh: Bad credentials (HTTP 401)';

/** A forge that answers in order; the checkout is a path nothing creates, since only `gh` is asked. */
async function forge(
  answers: readonly { exitCode: number; stdout?: string; stderr?: string }[],
) {
  const asked: string[][] = [];
  const said: string[] = [];
  const commands: ReleaseCommands = {
    capture: async (argv) => {
      asked.push([...argv]);
      const answer = answers[Math.min(asked.length, answers.length) - 1];
      if (answer === undefined)
        throw new Error('the forge was asked more than the test answers');
      return {
        exitCode: answer.exitCode,
        stdout: answer.stdout ?? '',
        stderr: answer.stderr ?? '',
      };
    },
    terminal: async () => {
      throw new Error('no terminal command in this test');
    },
  };
  const context: ReleaseContext = {
    root: absentPath(await temp('forge-again-'), 'checkout'),
    version: '1.2.3',
    tag: 'v1.2.3',
    commands,
    say: (line) => said.push(line),
  };
  return { context, asked, said };
}

const noSleep = async () => {};

describe('an idempotent forge call is asked again after a transient failure', () => {
  test('the release list is read again after a transport failure, and says so', async () => {
    const world = await forge([
      { exitCode: 1, stderr: GH_DNS },
      { exitCode: 0, stdout: '[]' },
    ]);
    expect(await releaseOnGithub(world.context, 'example-org/example-lib')).toBeNull();
    expect(world.asked).toHaveLength(2);
    expect(world.said).toEqual([
      '→ gh api repos/example-org/example-lib/releases?per_page=100&page=1: the forge did not answer (error connecting to api.github.com); asking again, attempt 2 of 3',
    ]);
  });

  test('transient failures and transient statuses are asked again up to the bound, and the last answer is returned', async () => {
    for (const stderr of [
      GH_DNS,
      GH_REFUSED,
      'HTTP 502: Bad Gateway (https://api.github.com/x)',
    ]) {
      const world = await forge([{ exitCode: 1, stderr }]);
      const outcome = await captureIdempotentGh(world.context, ['gh', 'api', 'x'], {
        sleep: noSleep,
      });
      expect(outcome.exitCode, stderr).toBe(1);
      expect(world.asked, stderr).toHaveLength(3);
    }
  });

  test('a permanent failure is answered at once', async () => {
    for (const stderr of [GH_UNAUTHORISED, GH_DNS_DEBUG, 'unknown flag: --nonsense']) {
      const world = await forge([
        { exitCode: 1, stderr },
        { exitCode: 0, stdout: '[]' },
      ]);
      const outcome = await captureIdempotentGh(world.context, ['gh', 'api', 'x'], {
        sleep: noSleep,
      });
      expect(outcome.exitCode, stderr).toBe(1);
      expect(world.asked, stderr).toHaveLength(1);
      expect(world.said, stderr).toEqual([]);
    }
  });

  test('a call that outlives its deadline is asked again the same way by a release stage and a workflow-run query', async () => {
    const timedOut = () =>
      new CommandBoundError('timeout', { cause: new Error('deadline') });
    let stageAsks = 0;
    const world = await forge([{ exitCode: 0, stdout: '[]' }]);
    world.context.commands.capture = async (argv) => {
      stageAsks += 1;
      if (stageAsks === 1) throw timedOut();
      world.asked.push([...argv]);
      return { exitCode: 0, stdout: '[]', stderr: '' };
    };
    const outcome = await captureIdempotentGh(world.context, ['gh', 'api', 'x'], {
      sleep: noSleep,
    });
    expect(outcome.exitCode).toBe(0);
    expect(stageAsks).toBe(2);
    expect(world.said).toEqual([
      '→ gh api x: the forge did not answer (it did not answer in time); asking again, attempt 2 of 3',
    ]);

    let queryAsks = 0;
    const answered = await runReadOnlyGhApi({
      args: ['api', 'x'],
      cwd: world.context.root,
      sleep: noSleep,
      execute: async () => {
        queryAsks += 1;
        if (queryAsks === 1) throw timedOut();
        return { exitCode: 0, stdout: '[]', stderr: '' };
      },
    });
    expect(answered.exitCode).toBe(0);
    expect(queryAsks).toBe(2);

    /* The last attempt's timeout is the caller's, thrown as it was, by both. */
    const always = await forge([]);
    always.context.commands.capture = async () => {
      throw timedOut();
    };
    await expect(
      captureIdempotentGh(always.context, ['gh', 'api', 'x'], { sleep: noSleep }),
    ).rejects.toBeInstanceOf(CommandBoundError);
    await expect(
      runReadOnlyGhApi({
        args: ['api', 'x'],
        cwd: world.context.root,
        sleep: noSleep,
        execute: async () => {
          throw timedOut();
        },
      }),
    ).rejects.toBeInstanceOf(CommandBoundError);
  });
});
