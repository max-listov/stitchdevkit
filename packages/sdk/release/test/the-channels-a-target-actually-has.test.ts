import { describe, expect, test } from 'bun:test';
import { chmod, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { RuntimeDefinitionSchema } from '../src/contract/runtime-owner.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import { createInstalledRuntimeOwner } from '../src/runtime/owner/installed-owner.ts';

const tempRoot = temporaryRoots();

/**
 * A node whose systemd is a script that answers `show` with the given `StandardOutput=`.
 *
 * The point of the fixture is the answer, not the supervisor: what is under test
 * is which channels the node offers for one target once systemd has told it where
 * that target writes.
 */
async function node(standardOutput: string) {
  const stateRoot = await tempRoot('devkit-target-channels-');
  const systemctl = path.join(stateRoot, 'systemctl');
  await writeFile(
    systemctl,
    [
      '#!/bin/sh',
      'echo "LogNamespace="',
      `echo "StandardOutput=${standardOutput}"`,
      '',
    ].join('\n'),
  );
  await chmod(systemctl, 0o755);
  const owner = await createInstalledRuntimeOwner({
    profile: HostAppsProfileSchema.parse({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'node-alpha',
      environment: 'production',
      stateRoot,
    }),
    platform: 'linux',
    bootId: async () => 'b'.repeat(64),
    systemctl,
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
            kind: 'systemd',
            domain: 'system',
            osUid: null,
            unit: 'fixture-service.service',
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
  test('a target writing both streams into one file offers combined and refuses out', async () => {
    const directory = await tempRoot('devkit-target-logs-');
    const both = path.join(directory, 'service.log');
    await writeFile(both, 'one line from either stream\n');
    const { owner } = await node(`file:${both}`);

    const refused = await owner.targetLogs(request('out'));
    expect(refused.status).toBe('unsupported');
    if (refused.status !== 'unsupported') throw new Error('expected a refusal');
    expect(refused.reason).toContain('combined');
    expect(refused.availableStreams).toEqual(['combined']);

    const combined = await owner.targetLogs(request('combined'));
    if (combined.status !== 'live') throw new Error('expected a live page');
    expect(combined.lines).toEqual(['one line from either stream']);
  });

  test('a target with discarded output is refused without inventing a file', async () => {
    const { owner } = await node('null');
    const refused = await owner.targetLogs(request('combined'));
    expect(refused.status).toBe('unsupported');
    if (refused.status !== 'unsupported') throw new Error('expected a refusal');
    expect(refused.availableStreams).toBeUndefined();
  });

  test('an action this node does not hold is not found, and not a refusal about channels', async () => {
    const { owner } = await node('null');
    const missing = await owner.targetLogs({
      ...request('combined'),
      actionId: 'absent',
    });
    expect(missing.status).toBe('not-found');
  });
});
