import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { open, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ResidentNodeReadAuditRecord } from '../src/node/resident/node-read-contract.ts';
import { createResidentNodeReadProcessor } from '../src/node/resident/node-read-processor.ts';
import { readResidentAudit } from '../src/node/resident/read-audit.ts';
import { residentReadDiagnostic } from '../src/node/resident/read-diagnostic.ts';

const tempRoot = temporaryRoots();

test('schema diagnostics keep bounded structural paths, never values or unknown keys', () => {
  const parsed = z
    .object({
      deployments: z.array(
        z.object({ resourceBudget: z.object({ cpuPercent: z.number().max(100) }) }),
      ),
      'secret-key': z.number(),
    })
    .safeParse({
      deployments: [{ resourceBudget: { cpuPercent: 200 } }],
      'secret-key': 'secret-value',
    });
  if (parsed.success) throw new Error('negative control accepted');
  const diagnostic = residentReadDiagnostic(parsed.error);
  expect(diagnostic.code).toBe('schema-invalid');
  expect(diagnostic.issues[0]?.path).toEqual([
    'deployments',
    0,
    'resourceBudget',
    'cpuPercent',
  ]);
  expect(JSON.stringify(diagnostic)).not.toMatch(/secret-key|secret-value|200/);
  expect(residentReadDiagnostic(new Error('token=secret /private/path'))).toEqual({
    code: 'operation-failed',
    issues: [],
  });
});

test('every failing operation returns generic response and records an owner diagnostic without poisoning the queue', async () => {
  const audit: ResidentNodeReadAuditRecord[] = [];
  const fail = async (): Promise<never> => {
    throw Object.assign(new Error('secret /private/path'), { code: 'EACCES' });
  };
  const processor = createResidentNodeReadProcessor({
    handlers: {
      snapshot: fail,
      targets: fail,
      failures: fail,
      observations: fail,
      plane: fail,
      ports: fail,
      routes: fail,
      databases: fail,
      publications: fail,
      receipt: fail,
      log: fail,
    },
    audit: async (record) => {
      audit.push(record);
    },
  });
  for (const operation of [
    'host-apps-snapshot',
    'node-targets-read',
    'node-plane-read',
    'node-ports-read',
    'node-routes-read',
    'node-databases-read',
    'node-publications-read',
    'node-release-observation-read',
    'host-app-failure-read',
    'node-release-receipt-read',
    'node-release-log-read',
  ]) {
    const requestId = randomUUID();
    const result = await processor(null, {
      schema: 'resident-node-read-request/v1',
      requestId,
      operation,
      ...(operation === 'host-app-failure-read' ? { target: 'fixture/api' } : {}),
      ...(operation === 'node-release-receipt-read'
        ? { reference: `nrr1_${'a'.repeat(43)}` }
        : {}),
      ...(operation === 'node-release-log-read'
        ? { reference: `nrl1_${'a'.repeat(43)}` }
        : {}),
    });
    expect(result).toEqual({
      schema: 'resident-node-read-response/v1',
      requestId,
      status: 'unavailable',
      reason: 'operation-failed',
    });
    expect(audit.at(-1)?.diagnostic).toEqual({ code: 'permission-denied', issues: [] });
    expect(JSON.stringify(audit.at(-1))).not.toMatch(/secret|private/);
  }
});

test('local lookup bounds generations, enforces ownership and refuses symlinks', async () => {
  const root = await tempRoot('resident-audit-');
  const auditFile = path.join(root, 'audit.jsonl');
  const requestId = randomUUID();
  const record: ResidentNodeReadAuditRecord = {
    schema: 'resident-node-read-audit/v1',
    requestId,
    operation: 'host-apps-snapshot',
    status: 'unavailable',
    caller: null,
    durationMs: 1,
    recordedAt: new Date().toISOString(),
    diagnostic: { code: 'operation-failed', issues: [] },
  };
  await writeFile(`${auditFile}.1`, `${JSON.stringify(record)}\n`);
  await writeFile(
    auditFile,
    `${JSON.stringify({ ...record, status: 'replayed', diagnostic: undefined })}\n`,
  );
  expect(await readResidentAudit({ requestId, auditFile, uid: 0 })).toEqual({
    status: 'found',
    record,
  });
  expect(await readResidentAudit({ requestId, auditFile, uid: 999999 })).toEqual({
    status: 'forbidden',
  });
  expect(await readResidentAudit({ requestId: randomUUID(), auditFile, uid: 0 })).toEqual(
    { status: 'not-found' },
  );
  const link = path.join(root, 'link');
  await symlink(auditFile, link);
  expect(await readResidentAudit({ requestId, auditFile: link, uid: 0 })).toEqual({
    status: 'unavailable',
  });
  const handle = await open(auditFile, 'r+');
  await handle.truncate(17 * 1_048_576 + 1);
  await handle.close();
  expect(await readResidentAudit({ requestId, auditFile, uid: 0 })).toEqual({
    status: 'too-large',
  });
});

test('diagnostic size is bounded and an audit write failure cannot poison following responses', async () => {
  const malformed = z
    .array(z.object({ state: z.number() }))
    .safeParse(Array.from({ length: 100 }, () => ({ state: 'secret' })));
  if (malformed.success) throw new Error('negative control accepted');
  expect(residentReadDiagnostic(malformed.error).issues).toHaveLength(8);
  let writes = 0;
  const fail = async (): Promise<never> => {
    throw new Error('secret cause');
  };
  const processor = createResidentNodeReadProcessor({
    handlers: {
      snapshot: fail,
      targets: fail,
      failures: fail,
      observations: fail,
      plane: fail,
      ports: fail,
      routes: fail,
      databases: fail,
      publications: fail,
      receipt: fail,
      log: fail,
    },
    audit: async () => {
      writes += 1;
      if (writes === 1) throw new Error('secret storage failure');
    },
  });
  for (let i = 0; i < 2; i += 1)
    expect(
      await processor(null, {
        schema: 'resident-node-read-request/v1',
        requestId: randomUUID(),
        operation: 'host-apps-snapshot',
      }),
    ).toMatchObject({ status: 'unavailable', reason: 'operation-failed' });
  expect(writes).toBe(2);
});
