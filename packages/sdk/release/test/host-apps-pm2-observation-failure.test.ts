import { describe, expect, test } from 'bun:test';
import { userInfo } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { CommandBoundError } from '../../src/command-error.ts';
import {
  Pm2ObservationFailureSchema,
  pm2ObservationFailure,
  pm2ObservationFailureCause,
} from '../src/host-apps/pm2/observation-failure.ts';
import { createBoundedPm2Observer } from '../src/host-apps/pm2/observer.ts';
import { Pm2ReadError } from '../src/host-apps/pm2/pm2-rpc-read.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import { pm2Home } from '../src/supervisor/pm2-home.ts';

const PRIVATE_TEXT = 'synthetic-private-token-do-not-publish';

describe('PM2 observation diagnostics', () => {
  test('typed transport and OS causes survive without secret-bearing messages or paths', () => {
    const system = Object.assign(new Error(`${PRIVATE_TEXT} /private/rpc.sock`), {
      code: 'ECONNREFUSED',
      path: `/private/${PRIVATE_TEXT}`,
    });
    const cause = new Pm2ReadError('pm2-read-existing-daemon-unavailable', {
      cause: system,
    });
    const failure = pm2ObservationFailure({ reason: 'rpc-failed', cause });
    expect(failure).toEqual({
      reason: 'rpc-failed',
      causes: [
        { code: 'pm2-read-existing-daemon-unavailable' },
        { code: 'ECONNREFUSED' },
      ],
    });
    expect(pm2ObservationFailureCause(failure)).toBe(cause);
    expect(Pm2ObservationFailureSchema.parse(failure)).toEqual(failure);
    expect(JSON.stringify(failure)).not.toContain(PRIVATE_TEXT);
    expect(JSON.stringify(failure)).not.toContain('/private/');
  });

  test('unknown reason, arbitrary code and a misleading error prefix cannot invent a known diagnostic', () => {
    const failure = pm2ObservationFailure({
      reason: PRIVATE_TEXT,
      cause: Object.assign(new Error(`pm2-read-timeout: ${PRIVATE_TEXT}`), {
        code: PRIVATE_TEXT,
        stdout: PRIVATE_TEXT,
      }),
    });
    expect(failure).toEqual({
      reason: 'observer-failed',
      causes: [{ code: 'unknown-cause' }],
    });
    expect(JSON.stringify(failure)).not.toContain(PRIVATE_TEXT);
    expect(JSON.stringify(failure)).not.toContain('pm2-read-timeout');
  });

  test('parser coordinates allow schema fields and row indexes while masking arbitrary keys', () => {
    const cause = new z.ZodError([
      {
        code: 'custom',
        path: [2, 'pm2_env', 'DEVKIT_RELEASE_SHA'],
        message: PRIVATE_TEXT,
      },
      { code: 'custom', path: [PRIVATE_TEXT], message: PRIVATE_TEXT },
    ]);
    expect(pm2ObservationFailure({ reason: 'unparseable', cause })).toEqual({
      reason: 'unparseable',
      causes: [
        {
          code: 'schema-invalid',
          schemaPaths: [[2, 'pm2_env', 'DEVKIT_RELEASE_SHA'], ['unknown-field']],
        },
      ],
    });
  });

  test('cycles and long cause chains stay bounded, including command and cancellation codes', () => {
    const cyclic = new Error(PRIVATE_TEXT);
    cyclic.cause = cyclic;
    expect(
      pm2ObservationFailure({ reason: 'capture-failed', cause: cyclic }).causes,
    ).toHaveLength(1);
    let chain: Error = new DOMException(PRIVATE_TEXT, 'AbortError');
    for (let index = 0; index < 12; index++)
      chain = new CommandBoundError(index % 2 === 0 ? 'timeout' : 'output-budget', {
        cause: chain,
      });
    expect(
      pm2ObservationFailure({ reason: 'capture-failed', cause: chain }).causes,
    ).toHaveLength(8);
    expect(
      pm2ObservationFailure({
        reason: 'capture-failed',
        cause: new DOMException(PRIVATE_TEXT, 'AbortError'),
      }).causes,
    ).toEqual([{ code: 'cancelled' }]);
  });

  test('batch and single reads preserve a capture refusal instead of returning an empty inventory', async () => {
    const observer = createBoundedPm2Observer({
      capture: async () => {
        throw new Pm2ReadError('pm2-read-timeout', {
          cause: new Error(PRIVATE_TEXT),
        });
      },
    });
    const single = await observer.observe('fixture');
    const batch = await observer.observeMany(['fixture', 'neighbour']);
    expect(single).toMatchObject({
      status: 'unavailable',
      failure: {
        reason: 'capture-failed',
        causes: [{ code: 'pm2-read-timeout' }, { code: 'unknown-cause' }],
      },
    });
    expect(batch.get('fixture')).toEqual(single);
    expect(batch.get('neighbour')).toEqual(single);
    expect(JSON.stringify(single)).not.toContain(PRIVATE_TEXT);
  });

  test('nonzero exit and invalid JSON are distinct refusals without command output', async () => {
    const failed = await createBoundedPm2Observer({
      capture: async () => ({
        exitCode: 19,
        stdout: PRIVATE_TEXT,
        stderr: PRIVATE_TEXT,
      }),
    }).observe('fixture');
    expect(failed.failure).toEqual({ reason: 'nonzero-exit', exitCode: 19 });
    const malformed = await createBoundedPm2Observer({
      capture: async () => ({ exitCode: 0, stdout: `[${PRIVATE_TEXT}`, stderr: '' }),
    }).observe('fixture');
    expect(malformed.failure?.reason).toBe('unparseable');
    expect(JSON.stringify([failed, malformed])).not.toContain(PRIVATE_TEXT);
  });

  test('an explicitly empty scope set is not evidence that the target is absent', async () => {
    expect(
      HostAppsProfileSchema.shape.observedScopes.safeParse({ pm2: [] }).success,
    ).toBe(false);
    let reads = 0;
    const observer = createBoundedPm2Observer({
      scopes: [],
      capture: async () => {
        reads++;
        return { exitCode: 0, stdout: '[]', stderr: '' };
      },
    });
    expect(await observer.observe('fixture')).toMatchObject({
      status: 'unavailable',
      failure: {
        reason: 'daemon-unknown',
        causes: [{ code: 'pm2-read-scope-invalid' }],
      },
    });
    expect(reads).toBe(0);
  });

  test('an online row with PID zero is invalid rather than a running process', async () => {
    const row = {
      name: 'fixture',
      pid: 0,
      pm_id: 0,
      monit: {},
      pm2_env: {
        status: 'online',
        restart_time: 0,
        pm_uptime: 0,
        DEVKIT_RELEASE_SHA: 'a'.repeat(40),
        DEVKIT_RELEASE_ROOT: '/srv/fixture/release',
      },
    };
    const observer = createBoundedPm2Observer({
      capture: async () => ({ exitCode: 0, stdout: JSON.stringify([row]), stderr: '' }),
    });
    expect(await observer.observe('fixture')).toMatchObject({
      status: 'unavailable',
      failure: { reason: 'invalid-row', rowIndices: [0] },
    });
    expect(
      await createBoundedPm2Observer({
        capture: async () => ({
          exitCode: 0,
          stdout: JSON.stringify([{ ...row, pid: 42 }]),
          stderr: '',
        }),
      }).observe('fixture'),
    ).toMatchObject({ status: 'running', pid: 42 });
  });
});

test('a declared home overrides HOME and account lookup; absent environment uses native account facts', () => {
  const unavailable = () => {
    throw new Error('An explicit home must not consult another source');
  };
  expect(pm2Home({ PM2_HOME: '/tmp/declared', HOME: '/tmp/ambient' }, unavailable)).toBe(
    '/tmp/declared',
  );
  expect(pm2Home({ HOME: '/tmp/ambient' }, unavailable)).toBe('/tmp/ambient/.pm2');
  expect(pm2Home({}, () => '/tmp/account')).toBe('/tmp/account/.pm2');
  expect(pm2Home({ HOME: '' }, () => '/tmp/account')).toBe('/tmp/account/.pm2');
  expect(pm2Home({})).toBe(path.join(userInfo().homedir, '.pm2'));
});
