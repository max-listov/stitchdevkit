import { expect, test } from 'bun:test';
import { rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { leaseRecord, writeOwnerRecord } from '../src/consumer-update/owner-state.ts';
import { nativeOwnerHarness } from './fixtures/consumer-owner-harness.ts';

const { running } = nativeOwnerHarness();

for (const drift of ['parent', 'generation', 'runtime', 'lock-inode']) {
  test(`native owner rejects ${drift} drift in independently observed proof`, async () => {
    const input = await running();
    if (drift === 'parent') {
      await writeOwnerRecord(
        leaseRecord(input.ready.launchId),
        {
          ...input.ready.lease,
          launch: { ...input.ready.lease.launch, controller: input.ready.lease.worker },
        },
        input.context,
      );
    } else if (drift === 'generation') {
      await writeOwnerRecord(
        leaseRecord(input.ready.launchId),
        { ...input.ready.lease, generation: crypto.randomUUID() },
        input.context,
      );
    } else if (drift === 'runtime') {
      await writeFile(
        path.join(input.ready.lease.launch.updaterRoot, 'src/index.js'),
        'export const tampered = true;\n',
      );
    } else {
      const lock = path.join(input.consumerRoot, '.devkit/update.lock');
      const replacement = `${lock}.replacement`;
      await writeFile(
        replacement,
        JSON.stringify({
          pid: input.ready.lease.worker.pid,
          process: input.ready.lease.worker.instance,
        }),
      );
      await rename(replacement, lock);
    }
    const completed = await input.finish(drift === 'generation' ? 'admit' : 'observe');
    expect(completed.code).toBe(1);
    if (drift !== 'generation') {
      const refusal = await Bun.file(path.join(input.root, 'refusal.json')).json();
      expect(refusal.reason).toContain(
        drift === 'runtime' ? 'runtime' : drift === 'lock-inode' ? 'inode' : 'intent',
      );
    }
  }, 120_000);
}
