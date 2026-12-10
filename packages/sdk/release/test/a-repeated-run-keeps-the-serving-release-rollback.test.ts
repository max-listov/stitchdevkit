import { describe, expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { git } from '../../../../test/fixtures/git.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../src/engine/command.ts';
import { verifyCurrentRelease } from '../src/engine/current-verification.ts';
import { createReleaseLayout, getActiveReleaseSha } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { readProductionRuntimeManifest } from '../src/runtime/manifest.ts';
import { readActiveRuntimeManifestSet } from '../src/runtime/manifest-registry.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { runRelease } from './fixtures/release-without-pm2.ts';
import { manifestReleaseFixture } from './runtime-manifest-fixture.ts';

/**
 * A release activated by a run that then failed its verification, run again.
 *
 * The repeat finds the release already prepared and binds it once more. It used
 * to take the predecessor from `current` — by then the release itself — and
 * write that into the runtime manifest as the rollback target, so the manifest
 * no longer matched the declaration and nothing, `verify` included, could
 * record the release as serving.
 */
async function wedgedRelease() {
  let healthy = true;
  const fixture = await manifestReleaseFixture(async () => {
    if (!healthy) throw new Error('fixture runtime is unhealthy');
  });
  const project = boundReleaseProject({
    ...fixture.project,
    recovery: {
      verificationFailure: {
        withoutDatabaseChanges: 'manual',
        withDatabaseChanges: 'manual',
      },
    },
  });
  const first = ReleaseOptionsSchema.parse({ ...fixture.options, project });
  await runRelease(first);
  healthy = false;
  await Bun.write(`${fixture.publisherRoot}/wedge.txt`, 'wedge\n');
  for (const args of [
    ['add', 'wedge.txt'],
    ['commit', '-m', 'wedge release'],
    ['push', 'origin', 'main'],
  ]) {
    await runStageCommand({
      command: 'git',
      args,
      cwd: fixture.publisherRoot,
      pathPolicy: 'bounded-system',
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
  }
  const wedgedSha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
  const wedged = ReleaseOptionsSchema.parse({
    ...first,
    command: 'auto',
    sha: wedgedSha,
  });
  await expect(runRelease(wedged)).rejects.toThrow('fixture runtime is unhealthy');
  healthy = true;
  const layout = createReleaseLayout(wedged);
  return {
    fixture,
    project,
    first,
    wedged,
    layout,
    manifestFile: path.join(layout.releaseRoot, '.release/runtime-manifest.json'),
  };
}

describe('a repeated run keeps the serving release its rollback target', () => {
  test('repeating the run leaves the manifest naming the predecessor, and verify records it', async () => {
    const { fixture, project, first, wedged, layout } = await wedgedRelease();
    expect(await getActiveReleaseSha(layout)).toBe(wedged.sha);

    await runRelease(wedged).catch(() => undefined);

    expect((await readProductionRuntimeManifest(layout))?.rollbackIdentity).toEqual({
      releaseSha: fixture.sha,
    });
    await verifyCurrentRelease(project, 'supervisor', first.plan);
    expect(
      (await readActiveRuntimeManifestSet(fixture.runtimeRoot)).manifests[0]?.releaseSha,
    ).toBe(wedged.sha);
  }, 60_000);

  test('verify restores a rollback target an earlier run overwrote, and nothing else', async () => {
    const { fixture, project, first, wedged, layout, manifestFile } =
      await wedgedRelease();
    const original = await readFile(manifestFile, 'utf8');
    const selfReferencing = (edit: (manifest: Record<string, unknown>) => void) => {
      const manifest = z.record(z.string(), z.unknown()).parse(JSON.parse(original));
      manifest.rollbackIdentity = { releaseSha: wedged.sha };
      edit(manifest);
      return `${JSON.stringify(manifest, null, 2)}\n`;
    };

    /* Negative control: a manifest that differs beyond the rollback target stays refused. */
    await writeFile(
      manifestFile,
      selfReferencing((manifest) => {
        manifest.repositoryId = 'another-repository';
      }),
    );
    await expect(verifyCurrentRelease(project, 'supervisor', first.plan)).rejects.toThrow(
      'Production runtime manifest differs from the exact release declaration',
    );

    /* The damage a repeated run left up to 0.150.0: the release names itself. */
    await writeFile(
      manifestFile,
      selfReferencing(() => undefined),
    );
    await verifyCurrentRelease(project, 'supervisor', first.plan);

    expect(await readFile(manifestFile, 'utf8')).toBe(original);
    expect((await readProductionRuntimeManifest(layout))?.rollbackIdentity).toEqual({
      releaseSha: fixture.sha,
    });
    expect(
      (await readActiveRuntimeManifestSet(fixture.runtimeRoot)).manifests[0]?.releaseSha,
    ).toBe(wedged.sha);
  }, 60_000);
});
