import { describe, expect, test } from 'bun:test';
import { chmod, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { RuntimeDefinitionSchema } from '../src/contract/runtime-owner.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import { createInstalledRuntimeOwner } from '../src/runtime/owner/installed-owner.ts';

const tempRoot = temporaryRoots();

/**
 * A node whose PM2 is a script that answers `jlist` with the given entry.
 *
 * The point of the fixture is the answer, not the supervisor: what is under test
 * is which channels the node offers for one target once PM2 has told it where
 * that target writes.
 */
async function node(pm2Env: Record<string, unknown>) {
  const stateRoot = await tempRoot('devkit-target-channels-');
  const pm2Command = path.join(stateRoot, 'pm2');
  const entry = { pm_id: 0, pid: 4242, pm2_env: { status: 'online', ...pm2Env } };
  await writeFile(
    pm2Command,
    `#!/bin/sh\ncat <<'JSON'\n${JSON.stringify([entry])}\nJSON\n`,
  );
  await chmod(pm2Command, 0o755);
  const owner = await createInstalledRuntimeOwner({
    profile: HostAppsProfileSchema.parse({
      schema: 'host-apps-profile/v1',
      mode: 'pm2',
      nodeId: 'node-alpha',
      environment: 'production',
      stateRoot,
      pm2Command,
    }),
    platform: process.platform,
    bootId: async () => 'b'.repeat(64),
  });
  const registered = await owner.register(
    0,
    RuntimeDefinitionSchema.parse({
      schema: 'runtime-definition/v1',
      id: 'fixture-service',
      revision: 1,
      label: 'A target with declared log files',
      actions: [
        {
          id: 'service',
          target: {
            kind: 'pm2',
            managerScope: path.join(stateRoot, 'pm2-home'),
            osUid: 501,
            pmId: 0,
          },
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
    }),
  );
  expect(registered.status).toBe('ok');
  return { owner, stateRoot };
}

const request = (stream: 'out' | 'err' | 'combined') => ({
  definitionId: 'fixture-service',
  actionId: 'service',
  stream,
  maxBytes: 64 * 1024,
  maxLines: 100,
});

describe('the channels a target actually has, not the ones its kind could have', () => {
  /*
   * PM2 accepts one path for both streams. A node that answered "pm2 means out
   * and err" would hand the same file over twice, and the person watching would
   * see every line duplicated and conclude the service is talkative.
   */
  test('a target writing both streams into one file offers combined and refuses out', async () => {
    const directory = await tempRoot('devkit-target-logs-');
    const both = path.join(directory, 'service.log');
    await writeFile(both, 'one line from either stream\n');
    const { owner } = await node({ pm_out_log_path: both, pm_err_log_path: both });

    const refused = await owner.targetLogs(request('out'));
    expect(refused.status).toBe('unsupported');
    if (refused.status !== 'unsupported') throw new Error('expected a refusal');
    expect(refused.reason).toContain('combined');
    expect(refused.availableStreams).toEqual(['combined']);

    const combined = await owner.targetLogs(request('combined'));
    if (combined.status !== 'live') throw new Error('expected a live page');
    expect(combined.lines).toEqual(['one line from either stream']);
  });

  test('a target writing two files offers both, and combined is refused by name', async () => {
    const directory = await tempRoot('devkit-target-logs-');
    const out = path.join(directory, 'service-out.log');
    const err = path.join(directory, 'service-err.log');
    await writeFile(out, 'from stdout\n');
    await writeFile(err, 'from stderr\n');
    const { owner } = await node({ pm_out_log_path: out, pm_err_log_path: err });

    const opened = await owner.targetLogs(request('out'));
    if (opened.status !== 'live') throw new Error('expected a live page');
    expect(opened.lines).toEqual(['from stdout']);
    const errors = await owner.targetLogs(request('err'));
    if (errors.status !== 'live') throw new Error('expected a live page');
    expect(errors.lines).toEqual(['from stderr']);

    const refused = await owner.targetLogs(request('combined'));
    expect(refused.status).toBe('unsupported');
    if (refused.status !== 'unsupported') throw new Error('expected a refusal');
    expect(refused.availableStreams).toEqual(['out', 'err']);
  });

  test('a target PM2 says nothing about is refused without inventing a file', async () => {
    const { owner } = await node({});
    const refused = await owner.targetLogs(request('out'));
    expect(refused.status).toBe('unsupported');
    if (refused.status !== 'unsupported') throw new Error('expected a refusal');
    expect(refused.availableStreams).toBeUndefined();
    expect(refused.reason).toContain('says nothing');
  });

  test('an action this node does not hold is not found, and not a refusal about channels', async () => {
    const { owner } = await node({});
    const missing = await owner.targetLogs({ ...request('out'), actionId: 'absent' });
    expect(missing.status).toBe('not-found');
  });
});
