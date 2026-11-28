import { expect, spyOn, test } from 'bun:test';
import { type FileHandle, open, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { resolvePm2StopPolicies } from '../src/adapters/pm2-stop-policy.ts';
import { retireVerifiedPm2StopPolicyAdoptions } from '../src/adapters/pm2-stop-policy-retirement.ts';
import {
  pm2StopPolicyRetirementFile,
  readPm2StopPolicyRetirement,
} from '../src/adapters/pm2-stop-policy-retirement-store.ts';
import { ReleaseVerificationSchema } from '../src/engine/evidence-schema.ts';
import { verifyRelease } from '../src/engine/stages/verify.ts';
import {
  pm2StopPolicyRetirementFixture,
  RETIREMENT_PROCESS,
} from './fixtures/pm2-stop-policy-retirement-state.ts';

test('published retirement restores its durability barrier before retry or future policy use', async () => {
  const f = await pm2StopPolicyRetirementFixture();
  const file = path.join(
    f.fixedContext.stateRoot,
    pm2StopPolicyRetirementFile(f.fixedContext, f.adoption),
  );
  const receiptDirectory = path.dirname(file);
  const probe = await open(f.root);
  const originalSync = probe.sync;
  const prototype = Object.getPrototypeOf(probe);
  await probe.close();
  let refuseSync = true;
  let directorySyncs = 0;
  const quiet = spyOn(console, 'log').mockImplementation(() => undefined);
  const syncing = spyOn(prototype, 'sync').mockImplementation(async function (
    this: FileHandle,
  ) {
    const actual = await this.stat();
    if (actual.isDirectory()) {
      const expected = await stat(receiptDirectory).catch((cause: unknown) => {
        if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT')
          return null;
        throw cause;
      });
      if (expected && actual.dev === expected.dev && actual.ino === expected.ino) {
        directorySyncs += 1;
        if (refuseSync) throw new Error('isolated-retirement-directory-sync-fault');
      }
    }
    return originalSync.call(this);
  });
  try {
    await expect(verifyRelease(f.options, {})).rejects.toThrow('directory-sync');
    const original = await readFile(file, 'utf8');
    await expect(readPm2StopPolicyRetirement(f.fixedContext, f.adoption)).rejects.toThrow(
      'pm2-stop-policy-retirement-unproven',
    );
    const resolve = () =>
      resolvePm2StopPolicies({
        context: f.nextContext,
        names: [RETIREMENT_PROCESS],
        snapshots: { [RETIREMENT_PROCESS]: f.fixed.snapshot },
      });
    await expect(resolve()).rejects.toThrow('pm2-stop-policy-retirement-unproven');
    const report = ReleaseVerificationSchema.parse(
      JSON.parse(
        await readFile(
          path.join(f.fixedContext.stateRoot, f.options.project.verificationReportFile),
          'utf8',
        ),
      ),
    );
    refuseSync = false;
    const beforeRetry = directorySyncs;
    await retireVerifiedPm2StopPolicyAdoptions({ options: f.options, report });
    expect(directorySyncs).toBeGreaterThan(beforeRetry);
    expect((await resolve())[RETIREMENT_PROCESS]?.source).toBe('generation');
    expect(await readFile(file, 'utf8')).toBe(original);
  } finally {
    syncing.mockRestore();
    quiet.mockRestore();
  }
});
