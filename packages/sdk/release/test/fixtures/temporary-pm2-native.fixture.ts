import { expect, test } from 'bun:test';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  nestedTestFailure,
  runProcess,
} from '../../../../../test/fixtures/run-process.ts';
import { sha256Hex } from '../../../src/canonical-json.ts';
import {
  pm2CliEnvironment,
  reconcilePm2TemporaryProcesses,
} from '../../src/adapters/index.ts';
import { createPm2TemporaryProcessTracker } from '../../src/adapters/pm2-handoff-temporary.ts';
import { defineReleaseProject } from '../../src/contract/project.ts';
import { parsePm2Jlist } from '../../src/foreign-text/pm2.ts';
import { readNodeTargets } from '../../src/node/read/targets-read.ts';
import type { Pm2TemporaryHistoricalProof } from '../../src/process/pm2-temporary-reconciliation-contract.ts';
import { createReleaseFixture } from '../project-fixture.ts';
import {
  temporaryAttempt,
  temporaryContext,
  temporaryHistoryFixture,
  temporaryIdentity,
} from './temporary-pm2.ts';

test('isolated native daemon proves future lifecycle and fenced historical disposition', async () => {
  const f = await temporaryHistoryFixture([]);
  const g = await createReleaseFixture();
  const project = defineReleaseProject({
    ...g.project,
    id: temporaryIdentity.projectId,
    runtimeRoot: f.runtimeRoot,
    observation: {
      enabled: true,
      deploymentId: temporaryIdentity.deploymentId,
      environment: temporaryIdentity.environment,
    },
    processes: g.project.processes.map((one) => ({ ...one, name: 'service' })),
  });
  const script = path.join(f.root, 'worker.js');
  await writeFile(script, 'setInterval(() => {}, 1000);\n');
  const pm2 = async (args: string[], extra: Record<string, string> = {}) => {
    const result = await runProcess(['pm2', ...args], f.root, {
      environment: { ...pm2CliEnvironment(), ...extra },
      timeoutMs: 15_000,
    });
    if (result.exitCode !== 0) throw nestedTestFailure(result);
    return result.stdout;
  };
  await pm2(['ping']);
  const completed = [];
  for (let generation = 0; generation < 2; generation++) {
    const context = temporaryContext();
    const tracker = createPm2TemporaryProcessTracker({
      ...context,
      context: () => undefined,
      checkpoint: async () => {},
      capabilities: {
        declarations: () => [{ logicalProcess: 'service', processName: 'overlap-west' }],
        readInventory: () => pm2(['jlist']),
      },
    });
    await tracker.observe('before-start');
    await pm2(['start', script, '--name', 'overlap-west'], {
      DEVKIT_RELEASE_SHA: context.process.sha,
      DEVKIT_RELEASE_ROOT: context.process.releaseRoot,
    });
    await tracker.observe('active');
    await tracker.observe('before-cleanup');
    await pm2(['delete', 'overlap-west']);
    await tracker.observe('retired');
    const evidence = tracker.evidence();
    expect(evidence.entries[0]?.state).toBe('retired');
    completed.push(temporaryAttempt(evidence));
  }
  for (const attempt of completed) await f.store(attempt);
  await pm2(['save', '--force']);
  const page = (
    await readNodeTargets(f.catalogFile, {
      temporaryProcesses: {
        identity: temporaryIdentity,
        processNames: ['overlap-west'],
        after: null,
        limit: 100,
      },
    })
  ).temporaryProcesses;
  if (page?.status !== 'ok') throw new Error('native lifecycle history unavailable');
  expect(page.records).toHaveLength(2);
  expect(new Set(page.records.map((record) => record.registrationId)).size).toBe(2);

  const context = temporaryContext();
  await pm2(['start', script, '--name', 'overlap-west'], {
    DEVKIT_RELEASE_SHA: context.process.sha,
    DEVKIT_RELEASE_ROOT: context.process.releaseRoot,
  });
  const rows = z
    .array(
      z.object({
        name: z.string(),
        pm_id: z.number(),
        pm2_env: z.object({ created_at: z.number() }),
      }),
    )
    .parse(parsePm2Jlist(await pm2(['jlist'])));
  const native = rows.find((row) => row.name === 'overlap-west');
  if (!native) throw new Error('native registration missing');
  const legacy = temporaryAttempt();
  await f.store(legacy);
  const archive = path.join(f.attemptsRoot, `${legacy.sha}-${legacy.attemptId}.json`);
  const original = await readFile(archive, 'utf8');
  const request = {
    requestId: crypto.randomUUID(),
    identity: temporaryIdentity,
    servingSha: legacy.sha,
    attempts: [
      { sha: legacy.sha, attemptId: legacy.attemptId, sha256: sha256Hex(original) },
    ],
    processNames: ['overlap-west'],
  };
  const releaseRoot = path.join(f.runtimeRoot, 'releases', legacy.sha);
  await mkdir(releaseRoot, { recursive: true });
  await symlink(releaseRoot, path.join(f.runtimeRoot, 'current'));
  let providerCalls = 0;
  const proofDigest = sha256Hex(`native ${native.pm_id}/${native.pm2_env.created_at}`);
  const proof: Pm2TemporaryHistoricalProof = {
    status: 'verified',
    coverage: 'complete-for-requested-registrations',
    evidenceDigests: [proofDigest],
    registrations: [
      {
        logicalProcess: 'service',
        processName: 'overlap-west',
        attemptId: legacy.attemptId,
        pmId: native.pm_id,
        registeredAt: new Date(native.pm2_env.created_at).toISOString(),
        proofDigest,
      },
    ],
  };
  const verifyHistorical = async () => {
    providerCalls++;
    return proof;
  };
  await expect(
    reconcilePm2TemporaryProcesses({ project, request, verifyHistorical, dryRun: true }),
  ).rejects.toThrow('registration-present');
  expect(providerCalls).toBe(0);
  await pm2(['delete', 'overlap-west']);
  await pm2(['save', '--force']);
  const preview = await reconcilePm2TemporaryProcesses({
    project,
    request,
    verifyHistorical,
    dryRun: true,
  });
  if (!('status' in preview) || preview.status !== 'would-reconcile')
    throw new Error('preview missing');
  await expect(
    reconcilePm2TemporaryProcesses({
      project,
      request,
      verifyHistorical: async () => ({
        status: 'unavailable',
        reason: 'history-incomplete',
      }),
      dryRun: true,
    }),
  ).rejects.toThrow('history-incomplete');
  let drift = 0;
  await expect(
    reconcilePm2TemporaryProcesses({
      project,
      request,
      verifyHistorical: async () =>
        ++drift === 1 ? proof : { status: 'unavailable', reason: 'history-incomplete' },
      dryRun: true,
    }),
  ).rejects.toThrow('proof-changed');
  await expect(
    reconcilePm2TemporaryProcesses({
      project,
      request,
      verifyHistorical,
      dryRun: false,
      expectedProofDigest: '0'.repeat(64),
    }),
  ).rejects.toThrow('preview-differs');
  const receipt = await reconcilePm2TemporaryProcesses({
    project,
    request,
    verifyHistorical,
    dryRun: false,
    expectedProofDigest: preview.proofDigest,
  });
  const replay = await reconcilePm2TemporaryProcesses({
    project,
    request,
    verifyHistorical,
    dryRun: false,
    expectedProofDigest: preview.proofDigest,
  });
  expect(replay).toEqual(receipt);
  if (!('records' in receipt)) throw new Error('receipt missing');
  expect(receipt.records[0]).toMatchObject({
    state: 'reconciled-absent',
    originalDeletion: 'not-established',
    registration: { source: 'retained-evidence', pmId: native.pm_id },
  });
  expect(await readFile(archive, 'utf8')).toBe(original);
  const readback = (
    await readNodeTargets(f.catalogFile, {
      temporaryProcesses: {
        identity: temporaryIdentity,
        processNames: ['overlap-west'],
        after: null,
        limit: 100,
      },
    })
  ).temporaryProcesses;
  expect(readback).toMatchObject({
    status: 'ok',
    records: expect.arrayContaining([
      expect.objectContaining({ state: 'reconciled-absent' }),
    ]),
  });
  const damaged = structuredClone(receipt);
  const record = damaged.records[0];
  if (!record?.registration) throw new Error('expected historical registration');
  record.registration.pmId += 100;
  await writeFile(
    path.join(
      f.runtimeRoot,
      'state/runtime/pm2-temporary-reconciliations',
      `${request.requestId}.json`,
    ),
    JSON.stringify(damaged),
  );
  await expect(
    reconcilePm2TemporaryProcesses({
      project,
      request,
      verifyHistorical,
      dryRun: false,
      expectedProofDigest: preview.proofDigest,
    }),
  ).rejects.toThrow('receipt-conflict');
  expect(
    (
      await readNodeTargets(f.catalogFile, {
        temporaryProcesses: {
          identity: temporaryIdentity,
          processNames: ['overlap-west'],
          after: null,
          limit: 100,
        },
      })
    ).temporaryProcesses,
  ).toMatchObject({ status: 'unavailable', reason: 'history-conflicting' });
  console.log(
    JSON.stringify({
      temporaryPm2: 'verified',
      generations: 2,
      historicalDisposition: 'reconciled-absent',
      originalDeletion: 'not-established',
      originalArchiveUnchanged: true,
    }),
  );
}, 55_000);
