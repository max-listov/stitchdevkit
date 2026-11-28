import { describe, expect, test } from 'bun:test';
import {
  RuntimeDefinitionSchema,
  type RuntimeTarget,
} from '../src/contract/runtime-owner.ts';
import { createPm2RuntimeAdapter } from '../src/runtime/driver/pm2-driver.ts';
import { hostCommandStub } from './fixtures/host-command-stub.ts';

/*
 * An absolute PM2 home that is not anybody's home directory: the public-surface
 * gate reads a home-shaped path as a private fact, which is the right call, and
 * what this fixture needs is only that the scope is absolute.
 */
const MANAGER_SCOPE = ['', 'opt', 'fixture-node', 'pm2-home'].join('/');

const target: Extract<RuntimeTarget, { kind: 'pm2' }> = {
  kind: 'pm2',
  managerScope: MANAGER_SCOPE,
  osUid: 501,
  pmId: 0,
};

function adapter(
  entries: readonly Record<string, unknown>[],
  seen?: { env: Record<string, string> | undefined }[],
) {
  return createPm2RuntimeAdapter({
    nodeId: 'node-alpha',
    bootId: async () => 'b'.repeat(64),
    pm2Command: '/opt/fixture-node/bin/pm2',
    command: hostCommandStub(async (request) => {
      seen?.push({ env: request.env });
      return { exitCode: 0, stdout: JSON.stringify(entries), stderr: '' };
    }),
  });
}

/** One declared action naming this target, built through the contract itself. */
const action = RuntimeDefinitionSchema.parse({
  schema: 'runtime-definition/v1',
  id: 'yt-dl-bot',
  revision: 1,
  label: 'PM2 observation fixture',
  actions: [
    {
      id: 'bot',
      target,
      role: 'primary',
      ownership: 'owned',
      desired: 'running',
      readiness: { kind: 'adapter', state: 'running', timeoutMs: 1_000 },
      port: { kind: 'none' },
      envAllowlist: [],
      secretRefs: [],
      environmentBindings: [],
      endpoints: [],
    },
  ],
  edges: [],
  remoteDependencies: [],
  maxParallel: 1,
}).actions[0];

function observedWith(
  seen: { env: Record<string, string> | undefined }[],
  entries: readonly Record<string, unknown>[],
) {
  if (!action) throw new Error('expected one declared action');
  const observe = adapter(entries, seen).observe;
  if (!observe) throw new Error('the pm2 adapter must observe');
  return observe({ action, target, signal: new AbortController().signal });
}

function observed(entries: readonly Record<string, unknown>[]) {
  if (!action) throw new Error('expected one declared action');
  const observe = adapter(entries).observe;
  if (!observe) throw new Error('the pm2 adapter must observe');
  return observe({ action, target, signal: new AbortController().signal });
}

function entry(status: string, extra: Record<string, unknown> = {}) {
  return {
    pm_id: 0,
    pid: 4242,
    pm2_env: { status, pm_uptime: 1_780_000_000_000 },
    ...extra,
  };
}

describe('what PM2 says about a target, in the node’s own words', () => {
  test('online with an uptime is running', async () => {
    expect((await observed([entry('online')])).status).toBe('running');
  });

  /*
   * A crashed process and a process someone stopped used to produce the same
   * word, and the first consumer of this adapter is a panel where one badge has
   * to tell a person which of the two happened.
   */
  for (const status of ['errored', 'launching', 'one-launch-status', 'stopping']) {
    test(`${status} is unknown with the reason, not stopped`, async () => {
      const result = await observed([entry(status)]);
      expect(result.status).toBe('unknown');
      expect(result.status === 'unknown' ? result.reason : null).toBe(
        `pm2 status: ${status}`,
      );
    });
  }

  test('an explicit stopped is stopped, and an absent target is too', async () => {
    expect((await observed([entry('stopped')])).status).toBe('stopped');
    expect((await observed([])).status).toBe('stopped');
  });
});

describe('how PM2 itself is reached', () => {
  /*
   * `pm2` is a script with `#!/usr/bin/env node`, so the call needs `node` to be
   * findable. Under launchd the inherited PATH is four entries and does not
   * include where Homebrew keeps node: a live macOS node reported `blocked` with
   * `env: node: No such file or directory` about a service that was running.
   * Linux hid it because `node` happens to sit in `/usr/bin`.
   */
  test('the call carries a PATH this node states, not only what it inherited', async () => {
    const seen: { env: Record<string, string> | undefined }[] = [];
    await observedWith(seen, [entry('online')]);
    const env = seen[0]?.env;
    expect(env?.PM2_HOME).toBe(MANAGER_SCOPE);
    const entries = (env?.PATH ?? '').split(':');
    /* Where the declared pm2 lives, so a runtime beside it is findable. */
    expect(entries).toContain('/opt/fixture-node/bin');
    /* And this platform's ordinary locations, whether or not they were inherited. */
    for (const ordinary of ['/usr/local/bin', '/usr/bin', '/bin']) {
      expect(entries).toContain(ordinary);
    }
    expect(new Set(entries).size).toBe(entries.length);
  });
});

describe('which channels a PM2 target actually has', () => {
  const logs = (entries: readonly Record<string, unknown>[]) => {
    const sources = adapter(entries).logSources;
    if (!sources) throw new Error('the pm2 adapter must say where a target writes');
    return sources({ target, signal: new AbortController().signal });
  };
  const out = ['', 'opt', 'fixture-node', 'pm2-home', 'logs', 'bot-out.log'].join('/');
  const err = ['', 'opt', 'fixture-node', 'pm2-home', 'logs', 'bot-error.log'].join('/');

  test('two files are two channels', async () => {
    expect(
      await logs([
        entry('online', { pm2_env: { pm_out_log_path: out, pm_err_log_path: err } }),
      ]),
    ).toEqual({ out, err });
  });

  /*
   * PM2 accepts one path for both streams. Declaring `out` and `err` for such a
   * target would read the same file twice, and the person watching would see
   * every line duplicated and blame the service.
   */
  test('one file for both streams is one combined channel, not two', async () => {
    expect(
      await logs([
        entry('online', { pm2_env: { pm_out_log_path: out, pm_err_log_path: out } }),
      ]),
    ).toEqual({ combined: out });
  });

  test('a target PM2 says nothing about has no channels', async () => {
    expect(await logs([entry('online', { pm2_env: { status: 'online' } })])).toEqual({});
    expect(await logs([])).toEqual({});
  });
});
