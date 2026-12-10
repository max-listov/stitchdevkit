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

/** A node whose systemd answers with one active unit writing one log file. */
async function node() {
  const stateRoot = await tempRoot('devkit-observed-log-');
  const logDir = path.join(stateRoot, 'logs');
  await mkdir(logDir, { recursive: true });
  const logFile = path.join(logDir, 'live-bot.log');
  await writeFile(logFile, 'first line\nsecond line\n');
  const systemctl = path.join(stateRoot, 'systemctl');
  await writeFile(
    systemctl,
    [
      '#!/bin/sh',
      'for arg in "$@"; do',
      '  if [ "$arg" = "list-units" ]; then',
      '    echo "live-bot.service loaded active running Live Bot"',
      '    exit 0',
      '  fi',
      '  if [ "$arg" = "show" ]; then',
      '    echo "Id=live-bot.service"',
      '    echo "ActiveState=active"',
      '    echo "MainPID=4242"',
      '    echo "InvocationID=inv-live-bot"',
      '    echo "FragmentPath=/etc/systemd/system/live-bot.service"',
      `    echo "StandardOutput=file:${logFile}"`,
      '    echo "Transient=no"',
      '    echo "Slice=system.slice"',
      '    echo "ExecStart={ path=/usr/local/bin/bun ; argv[]=/usr/local/bin/bun dist/bot.js ; ignore_errors=no }"',
      '    exit 0',
      '  fi',
      'done',
      'exit 1',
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
  return { owner, logFile };
}

describe('a log is read by what the node sees, not only by what it was told', () => {
  test('a sighting with no declaration anywhere reads its own output', async () => {
    const { owner } = await node();
    const page = await owner.observedTargets();
    const driver = page.drivers.find((entry) => entry.kind === 'systemd');
    if (driver?.status !== 'listed') throw new Error('the systemd driver listed');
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
