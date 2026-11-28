import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ReleaseProbe } from '../src/contract/adapters.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { selectRollbackProbes } from '../src/engine/stages/rollback-probes.ts';
import { createReleaseFixture } from './project-fixture.ts';

const probe = (id: string, dependsOn?: string[]): ReleaseProbe => ({
  id,
  phase: 'post-activation',
  ...(dependsOn ? { dependsOn } : {}),
  async verify() {},
});

async function retainedRelease(manifest: unknown | null) {
  const fixture = await createReleaseFixture();
  const layout = createReleaseLayout(ReleaseOptionsSchema.parse(fixture.options));
  if (manifest !== null) {
    await mkdir(path.join(layout.releaseRoot, '.release'), { recursive: true });
    await writeFile(
      path.join(layout.releaseRoot, '.release/runtime-manifest.json'),
      JSON.stringify(manifest),
    );
  }
  return layout;
}

/*
 * Measured on a node: the candidate's readiness probe expected the renamed
 * application id, so a rollback to the release before the rename could never
 * verify, though that release was up and answering as it always had.
 */
describe('a rollback asks the retained release only what it promised', () => {
  test('probes the retained manifest never declared are not run, nor what depends on them', async () => {
    const layout = await retainedRelease({
      schemaVersion: 9,
      targets: [{ id: 'api', probes: ['local-health', 'public-health'] }],
    });
    const selected = await selectRollbackProbes(layout, [
      probe('local-health'),
      probe('public-health', ['local-health']),
      probe('bot-readiness'),
      probe('after-readiness', ['bot-readiness']),
    ]);
    expect(selected.map((entry) => entry.id)).toEqual(['local-health', 'public-health']);
  });

  /* Negative control: nothing narrower is known, so nothing is dropped. */
  test('a retained release without a readable manifest keeps every probe', async () => {
    const layout = await retainedRelease(null);
    const probes = [probe('local-health'), probe('bot-readiness')];
    expect((await selectRollbackProbes(layout, probes)).map((entry) => entry.id)).toEqual(
      ['local-health', 'bot-readiness'],
    );
  });
});
