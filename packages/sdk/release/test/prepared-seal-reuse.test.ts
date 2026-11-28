import { expect, test } from 'bun:test';
import { rm } from 'node:fs/promises';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { prepareRelease } from '../src/engine/stages/prepare.ts';
import { syncSource } from '../src/engine/stages/sync.ts';
import { createReleaseFixture } from './project-fixture.ts';

test('a prepared tree without a seal is distinct from a retained complete candidate on same-SHA retry', async () => {
  const fixture = await createReleaseFixture();
  try {
    const options = ReleaseOptionsSchema.parse({ ...fixture.options, command: 'auto' });
    await syncSource(options);
    await prepareRelease(options);
    await runRelease(ReleaseOptionsSchema.parse({ ...options, command: 'rehearse' }));
    const layout = createReleaseLayout(options);
    const first = ReleaseAttemptSchema.parse(
      await Bun.file(layout.attemptReportPath).json(),
    );
    expect(first.candidateReused).toBeTrue();
    expect(first.candidateSealReused).toBeFalse();
    await runRelease(options);
    const second = ReleaseAttemptSchema.parse(
      await Bun.file(layout.attemptReportPath).json(),
    );
    expect(second.attemptId).not.toBe(first.attemptId);
    expect(second.candidateReused).toBeTrue();
    expect(second.candidateSealReused).toBeTrue();
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
}, 120000);
