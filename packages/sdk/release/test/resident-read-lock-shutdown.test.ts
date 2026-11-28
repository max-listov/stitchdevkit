import { expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { callResidentNodeRead } from '../src/node/resident/node-read-client.ts';
import { ResidentNodeReadAuditRecordSchema } from '../src/node/resident/node-read-contract.ts';
import { ResidentNodeReadRequestSchema } from '../src/node/resident/node-read-request.ts';
import { startResidentNodeReadService } from '../src/node/resident/node-read-service.ts';
import { withKernelFileLock } from '../src/system/kernel-file-lock.ts';

const tempRoot = temporaryRoots();

for (const lock of ['catalog', 'index']) {
  for (const operation of [
    'node-release-observation-read',
    'node-release-receipt-read',
    'node-release-log-read',
  ]) {
    test(`shutdown cancels ${operation} waiting for the ${lock} writer without releasing its lock`, async () => {
      const root = await tempRoot('resident-read-lock-');
      const stateRoot = path.join(root, 'apps');
      const profileFile = path.join(root, 'profile.json');
      await writeFile(
        profileFile,
        JSON.stringify({
          schema: 'host-apps-profile/v1',
          mode: 'systemd',
          nodeId: 'fixture-node',
          environment: 'test',
          stateRoot,
        }),
      );
      const socketPath = path.join(root, 'resident.sock');
      const service = await startResidentNodeReadService({ profileFile, socketPath });
      let releaseLock: (() => void) | undefined;
      let acquired: (() => void) | undefined;
      const held = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
      const ready = new Promise<void>((resolve) => {
        acquired = resolve;
      });
      const lockFile =
        lock === 'catalog'
          ? path.join(stateRoot, 'catalog.json.lock')
          : path.join(root, 'node-release-observation', '.index.lock');
      const writer = withKernelFileLock(lockFile, async () => {
        acquired?.();
        await held;
      });
      let close: Promise<void> | undefined;
      try {
        await ready;
        const request = ResidentNodeReadRequestSchema.parse({
          schema: 'resident-node-read-request/v1',
          requestId: crypto.randomUUID(),
          operation,
          ...(operation === 'node-release-observation-read'
            ? { after: null, limit: 10 }
            : {
                reference: `${operation === 'node-release-receipt-read' ? 'nrr1' : 'nrl1'}_${'a'.repeat(43)}`,
                maxBytes: 1024,
                ...(operation === 'node-release-log-read'
                  ? { after: null, maxLines: 10 }
                  : {}),
              }),
        });
        const response = callResidentNodeRead(request, { socketPath }).catch(() => null);
        await until(
          () => service.inFlight().residentRead > 0,
          5_000,
          'the read entered the service',
        );
        expect(service.inFlight().residentRead).toBe(1);
        // sleeps: lets the held read settle into the lock wait before shutdown starts.
        await Bun.sleep(50);
        const started = performance.now();
        close = service.close();
        await Promise.race([
          close,
          // sleeps: the bound that fails the test when shutdown waits for the installer that waits for shutdown.
          Bun.sleep(1_000).then(() => {
            throw new Error('shutdown waits for the installer that waits for shutdown');
          }),
        ]);
        expect(performance.now() - started).toBeLessThan(1_000);
        expect(service.inFlight().residentRead).toBe(0);
        const records = (
          await readFile(path.join(stateRoot, 'resident-read/audit.jsonl'), 'utf8')
        )
          .trim()
          .split('\n')
          .map((line) => ResidentNodeReadAuditRecordSchema.parse(JSON.parse(line)));
        expect(records).toHaveLength(1);
        expect(records[0]).toMatchObject({
          requestId: request.requestId,
          operation,
          status: 'unavailable',
        });
        await response;
      } finally {
        releaseLock?.();
        await writer;
        await (close ?? service.close());
      }
    });
  }
}
