import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import { createInstalledRuntimeOwner } from '../src/runtime/owner/installed-owner.ts';
import { runtimeOwnerContract } from '../src/runtime/owner/owner-contract.ts';

/*
 * The other half of `observed-targets`.
 *
 * The listing handed out an address and the log could not be read by it: reading a
 * target's output still went through `definitionId` + `actionId`, that is, through
 * declaring that you manage the thing. Those are two different questions, and the
 * second one is not what a person is asking when they want to see a log — so for a
 * release the node could tell you what was running and could not show you its
 * output unless somebody had registered it first.
 */

const tempRoot = temporaryRoots();

/** A node whose PM2 answers `jlist` with one online application writing one file. */
async function node() {
  const stateRoot = await tempRoot('devkit-observed-log-');
  const home = path.join(stateRoot, 'pm2-home');
  await mkdir(home, { recursive: true });
  const logFile = path.join(home, 'live-bot.log');
  await writeFile(logFile, 'first line\nsecond line\n');
  const pm2Command = path.join(stateRoot, 'pm2');
  const entry = {
    pm_id: 0,
    name: 'live-bot',
    pid: 4242,
    pm2_env: {
      status: 'online',
      pm_uptime: 1_700_000_000_000,
      pm_out_log_path: logFile,
      pm_err_log_path: logFile,
    },
  };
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
      /* The declaration without which the listing cannot be asked at all. */
      observedScopes: { pm2: [{ managerScope: home, osUid: 501 }] },
    }),
    platform: process.platform,
    bootId: async () => 'b'.repeat(64),
  });
  return { owner, logFile };
}

describe('a log is read by what the node sees, not only by what it was told', () => {
  test('a sighting with no declaration anywhere reads its own output', async () => {
    const { owner } = await node();
    const page = await owner.observedTargets();
    const driver = page.drivers.find((entry) => entry.kind === 'pm2');
    if (driver?.status !== 'listed') throw new Error('the pm2 driver listed');
    const sighted = driver.targets[0];
    if (!sighted) throw new Error('one application is listed');
    const slice = await owner.targetLogs({
      observationId: sighted.observationId,
      stream: 'combined',
      maxBytes: 64 * 1024,
      maxLines: 100,
    });
    if (slice.status !== 'live' && slice.status !== 'ended')
      throw new Error(`expected a page, got ${slice.status}`);
    expect(slice.lines).toEqual(['first line', 'second line']);
    /*
     * Zero, and it is the honest number rather than a gap. A sighting carries no
     * declaration, so it carries no allowlist — and this field is exactly how a
     * reader learns how much redaction a page had, instead of inferring «safe»
     * from the fact that redaction exists somewhere.
     */
    expect(slice.redaction).toEqual({ declaredNames: 0, appliedValues: 0 });
  });

  test('an observation the node does not hold says so in its own word', async () => {
    const { owner } = await node();
    const slice = await owner.targetLogs({
      observationId: `obs1_${crypto.randomUUID()}`,
      stream: 'combined',
      maxBytes: 64 * 1024,
      maxLines: 100,
    });
    /*
     * The falsification this test exists for: `not-found` would say the service
     * disappeared, and the caller's correct move — list again — is the one that
     * reading would argue against. Collapsing the two is the defect.
     */
    expect(slice.status).toBe('observation-expired');
    expect(slice.status === 'observation-expired' && slice.reason).toContain(
      'observed-targets',
    );
  });

  test('the declared address still works, so the second form added and replaced nothing', async () => {
    const { owner } = await node();
    const slice = await owner.targetLogs({
      definitionId: 'nothing-registered',
      actionId: 'service',
      stream: 'combined',
      maxBytes: 64 * 1024,
      maxLines: 100,
    });
    expect(slice.status).toBe('not-found');
  });
});

describe('a target is addressed one way, and the request says which', () => {
  const input = runtimeOwnerContract.endpoints['target-logs'].input;
  const base: {
    requestId: string;
    stream: 'combined';
    maxBytes: number;
    maxLines: number;
  } = {
    requestId: crypto.randomUUID(),
    stream: 'combined',
    maxBytes: 1_024,
    maxLines: 10,
  };

  test('a declaration alone parses', () => {
    expect(
      input.safeParse({ ...base, definitionId: 'svc', actionId: 'main' }).success,
    ).toBe(true);
  });

  test('a sighting alone parses', () => {
    expect(input.safeParse({ ...base, observationId: 'obs1_x' }).success).toBe(true);
  });

  test('both at once is refused, because a precedence rule decides quietly', () => {
    const parsed = input.safeParse({
      ...base,
      definitionId: 'svc',
      actionId: 'main',
      observationId: 'obs1_x',
    });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues[0]?.message).toContain('exactly one of the two');
  });

  test('neither is refused, so a request that names no target cannot be sent', () => {
    expect(input.safeParse(base).success).toBe(false);
  });

  test('half a declaration is refused, not treated as a sighting', () => {
    expect(input.safeParse({ ...base, definitionId: 'svc' }).success).toBe(false);
  });
});
