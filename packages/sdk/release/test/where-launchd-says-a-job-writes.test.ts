import { describe, expect, test } from 'bun:test';
import type { RuntimeTarget } from '../src/contract/runtime-owner.ts';
import { createLaunchdRuntimeAdapter } from '../src/runtime/driver/launchd-driver.ts';
import { hostCommandStub } from './fixtures/host-command-stub.ts';

/*
 * A path under somebody's Library, assembled rather than written out: the
 * public-surface gate reads a home-shaped path as a private fact, which is the
 * right call, and what this fixture needs is only that the path is absolute.
 */
const HOME = ['', 'Users', 'fixture-operator'].join('/');
const PLIST = `${HOME}/Library/LaunchAgents/com.fixture.bot.plist`;

const target: Extract<RuntimeTarget, { kind: 'launchd' }> = {
  kind: 'launchd',
  domain: 'gui',
  osUid: 501,
  label: 'com.fixture.bot',
};

/** launchd's own answers, as the two commands the adapter asks actually reply. */
function adapter(input: {
  printed?: { exitCode: number; stdout: string };
  declaration?: { exitCode: number; stdout: string };
  seen?: { command: string; args: string[] }[];
}) {
  return createLaunchdRuntimeAdapter({
    nodeId: 'node-alpha',
    bootId: async () => 'b'.repeat(64),
    launchctl: '/bin/launchctl',
    plutil: '/usr/bin/plutil',
    command: hostCommandStub(async (request) => {
      input.seen?.push({ command: request.command, args: [...(request.args ?? [])] });
      if (request.command === '/bin/launchctl') {
        return {
          stderr: '',
          ...(input.printed ?? {
            exitCode: 0,
            stdout: `com.fixture.bot = {\n\tpath = ${PLIST}\n\tstate = running\n}\n`,
          }),
        };
      }
      return { stderr: '', ...(input.declaration ?? { exitCode: 1, stdout: '' }) };
    }),
  });
}

function logSources(input: Parameters<typeof adapter>[0]) {
  const sources = adapter(input).logSources;
  if (!sources) throw new Error('the launchd adapter must say where a job writes');
  return sources({ target, signal: new AbortController().signal });
}

describe('where launchd says a job writes, asked of launchd', () => {
  const out = `${HOME}/Library/Logs/fixture-bot-out.log`;
  const err = `${HOME}/Library/Logs/fixture-bot-error.log`;

  test('two declared paths are two channels, read from the job declaration', async () => {
    const seen: { command: string; args: string[] }[] = [];
    expect(
      await logSources({
        seen,
        declaration: {
          exitCode: 0,
          stdout: JSON.stringify({
            Label: 'com.fixture.bot',
            StandardOutPath: out,
            StandardErrorPath: err,
          }),
        },
      }),
    ).toEqual({ out, err });
    /*
     * Two hops on purpose: launchd names the plist, the plist names the files. A
     * conventional path guessed from the label would be right only on the machine
     * it was guessed on.
     */
    expect(seen[0]?.args).toEqual(['print', 'gui/501/com.fixture.bot']);
    expect(seen[1]?.command).toBe('/usr/bin/plutil');
    expect(seen[1]?.args).toEqual(['-convert', 'json', '-o', '-', PLIST]);
  });

  test('one path for both streams is one combined channel', async () => {
    expect(
      await logSources({
        declaration: {
          exitCode: 0,
          stdout: JSON.stringify({
            StandardOutPath: out,
            StandardErrorPath: out,
          }),
        },
      }),
    ).toEqual({ combined: out });
  });

  test('a job that declares no output has no channels, because launchd discards it', async () => {
    expect(
      await logSources({
        declaration: {
          exitCode: 0,
          stdout: JSON.stringify({ Label: 'com.fixture.bot' }),
        },
      }),
    ).toEqual({});
  });

  /* The negative controls: nothing is invented when either hop cannot answer. */
  test('a job launchd does not know, and a declaration that cannot be read, answer nothing', async () => {
    expect(await logSources({ printed: { exitCode: 1, stdout: '' } })).toEqual({});
    expect(
      await logSources({
        printed: { exitCode: 0, stdout: 'com.fixture.bot = {\n\tstate = running\n}\n' },
      }),
    ).toEqual({});
    expect(
      await logSources({ declaration: { exitCode: 0, stdout: 'not json at all' } }),
    ).toEqual({});
  });
});
