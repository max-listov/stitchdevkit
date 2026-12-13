import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from 'stitchdevkit';
import { git } from '../../../../test/fixtures/git.ts';
import { runPendingReleaseGc } from '../src/engine/gc.ts';
import { createReleaseLayout, pathExists } from '../src/engine/layout.ts';
import { readReleaseMetadata } from '../src/engine/metadata.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { reusedOutputForProcess } from '../src/engine/reused-output.ts';
import { prepareReleaseSources } from '../src/engine/stages/prepare-sources.ts';
import { readServingComposition } from '../src/plan/serving-composition.ts';
import { createProcessScopedFixture } from './fixtures/process-scoped-reuse.ts';

async function release(
  setup: Awaited<ReturnType<typeof createProcessScopedFixture>>,
  component: string,
  content: string,
  fail = false,
) {
  const source = `packages/${component}/change.ts`;
  await mkdir(path.dirname(path.join(setup.base.publisherRoot, source)), {
    recursive: true,
  });
  await writeFile(path.join(setup.base.publisherRoot, source), content);
  if (component === 'web')
    await writeFile(
      path.join(setup.base.publisherRoot, setup.launcher),
      `console.log(${JSON.stringify(content)});\n`,
    );
  await git(
    setup.base.publisherRoot,
    'add',
    source,
    ...(component === 'web' ? [setup.launcher] : []),
  );
  await git(setup.base.publisherRoot, 'commit', '-m', `fixture ${component} change`);
  await git(setup.base.publisherRoot, 'push', 'origin', 'main');
  const sha = await git(setup.base.publisherRoot, 'rev-parse', 'HEAD');
  const servingComposition = await readServingComposition(setup.base.runtimeRoot);
  if (!servingComposition) throw new Error('missing serving composition');
  const options = ReleaseOptionsSchema.parse({
    ...setup.options,
    command: 'auto',
    sha,
    plan: { ...setup.plan([component]), servingComposition },
  });
  if (fail) setup.fail();
  await runRelease(options);
  return options;
}

test('full → web → backend → tma keeps shared executables in different immutable serving roots', async () => {
  const setup = await createProcessScopedFixture();
  await runRelease(setup.options);
  const initial = setup.snapshot();
  const root = createReleaseLayout(setup.options).releaseRoot;
  const initialLauncher = await readFile(path.join(root, setup.launcher));
  const web = await release(setup, 'web', 'web S1');
  const afterWeb = setup.snapshot();
  expect(afterWeb.backend).toEqual(initial.backend);
  expect(afterWeb.tma).toEqual(initial.tma);
  const backend = await release(setup, 'backend', 'backend S2');
  const afterBackend = setup.snapshot();
  expect(afterBackend.web).toEqual(afterWeb.web);
  expect(afterBackend.tma).toEqual(initial.tma);
  const metadata = await readReleaseMetadata(createReleaseLayout(backend));
  const retainedWeb = reusedOutputForProcess(
    metadata.reusedOutputBindings,
    setup.launcher,
    'web',
  );
  const retainedTma = reusedOutputForProcess(
    metadata.reusedOutputBindings,
    setup.launcher,
    'tma',
  );
  expect(retainedWeb?.sha).toBe(web.sha);
  expect(retainedTma?.sha).toBe(setup.options.sha);
  expect(retainedWeb?.releaseRoot).not.toBe(retainedTma?.releaseRoot);
  expect(retainedWeb?.digest).not.toBe(retainedTma?.digest);
  expect(await readFile(path.join(root, setup.launcher))).toEqual(initialLauncher);
  const tma = await release(setup, 'tma', 'tma S3');
  const afterTma = setup.snapshot();
  expect(afterTma.backend).toEqual(afterBackend.backend);
  expect(afterTma.web).toEqual(afterBackend.web);
  const sealed = await readFile(createReleaseLayout(tma).metadataPath);
  await expect(
    prepareReleaseSources(
      ReleaseOptionsSchema.parse({ ...tma, plan: setup.plan(['backend', 'tma']) }),
    ),
  ).rejects.toThrow('candidate-composition-mismatch');
  expect(await readFile(createReleaseLayout(tma).metadataPath)).toEqual(sealed);
  const pinnedBackend = afterTma.backend?.releaseRoot;
  const pinnedTma = afterTma.tma?.releaseRoot;
  if (!pinnedBackend || !pinnedTma) throw new Error('missing retained roots');
  const before = canonicalJson({ backend: afterTma.backend, tma: afterTma.tma });
  let latest = tma;
  for (let revision = 0; revision < 4; revision++)
    latest = await release(setup, 'web', `web S${revision + 4}`);
  await runPendingReleaseGc(latest);
  expect(await pathExists(createReleaseLayout(web).releaseRoot)).toBeFalse();
  expect(await pathExists(pinnedBackend)).toBeTrue();
  expect(await pathExists(pinnedTma)).toBeTrue();
  expect(
    canonicalJson({ backend: setup.snapshot().backend, tma: setup.snapshot().tma }),
  ).toBe(before);
}, 120_000);

test('a partial activation failure preserves unrelated generations and can retry without editing old roots', async () => {
  const setup = await createProcessScopedFixture();
  await runRelease(setup.options);
  const web = await release(setup, 'web', 'web S1');
  const before = setup.snapshot();
  await expect(release(setup, 'backend', 'backend failed S2', true)).rejects.toThrow(
    'fixture partial activation failure',
  );
  const after = setup.snapshot();
  expect(after.web).toEqual(before.web);
  expect(after.tma).toEqual(before.tma);
  expect(after.backend?.releaseSha).toBe(before.backend?.releaseSha);
  expect((await readServingComposition(setup.base.runtimeRoot))?.releaseSha).toBe(
    web.sha,
  );
  const sha = await git(setup.base.publisherRoot, 'rev-parse', 'HEAD');
  const servingComposition = await readServingComposition(setup.base.runtimeRoot);
  await runRelease(
    ReleaseOptionsSchema.parse({
      ...setup.options,
      command: 'auto',
      sha,
      plan: { ...setup.plan(['backend']), servingComposition },
    }),
  );
  expect(setup.snapshot().backend?.releaseSha).toBe(sha);
  expect(setup.snapshot().web).toEqual(before.web);
  expect(setup.snapshot().tma).toEqual(before.tma);
}, 120_000);
