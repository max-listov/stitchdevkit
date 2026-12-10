import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { outputsWrittenAfterActivation } from '../src/host-apps/output-writes.ts';
import { createRuntimeGeneration } from '../src/runtime/generation.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { portableProject } from './fixtures/portable-project.ts';

const tempRoot = temporaryRoots();
const sha = 'c'.repeat(40);
const output = 'services/web/.next';

const nextTick = () =>
  // sleeps: file timestamps come from a coarse kernel clock, so a step that must be later waits one tick out.
  Bun.sleep(25);

/*
 * The next release proves its predecessor by hashing the serving output against the binding taken
 * at activation. A runtime that writes its cache inside that output (Next.js images) made the
 * refusal at the next `activate` the first sign; the doctor names the tree before then.
 */
async function servingRelease(runtimeStatePaths: string[]) {
  const root = await tempRoot('output-written-after-activation-');
  const releaseRoot = path.join(root, 'releases', sha);
  const project = boundReleaseProject({
    ...portableProject,
    processes: portableProject.processes.map((process) =>
      process.name === 'example-web' ? { ...process, runtimeStatePaths } : process,
    ),
  });
  const context = {
    project,
    sha,
    releaseRoot,
    stateRoot: path.join(root, 'state'),
    currentLink: path.join(root, 'current'),
  };
  await mkdir(path.join(releaseRoot, output, 'server'), { recursive: true });
  await writeFile(path.join(releaseRoot, output, 'server', 'page.js'), 'built\n');
  await nextTick();
  await writeFile(
    path.join(releaseRoot, '.release.json'),
    JSON.stringify({
      sha,
      runtimeGenerations: {
        'example-web': createRuntimeGeneration(context, 'example-web'),
      },
    }),
  );
  await nextTick();
  const snapshot = {
    rows: [
      {
        binding: {
          status: 'verified',
          releaseRoot,
          outputs: { [output]: 'a'.repeat(64) },
        },
      },
    ],
  };
  const runtimeWrites = async () => {
    const images = path.join(releaseRoot, output, 'cache', 'images');
    await mkdir(images, { recursive: true });
    for (const name of ['a.webp', 'b.webp', 'c.webp'])
      await writeFile(path.join(images, name), name);
  };
  return { releaseRoot, snapshot, runtimeWrites };
}

test('a tree written after activation is named with the directory that took the writes', async () => {
  const serving = await servingRelease([]);
  expect(await outputsWrittenAfterActivation(serving.snapshot)).toEqual([]);
  await serving.runtimeWrites();
  expect(await outputsWrittenAfterActivation(serving.snapshot)).toEqual([
    {
      releaseRoot: serving.releaseRoot,
      output,
      entries: 5,
      directories: [`${output}/cache/images`, output, `${output}/cache`],
    },
  ]);
});

test('a write into a declared runtime-state path is not a finding', async () => {
  const serving = await servingRelease([`${output}/cache`]);
  await serving.runtimeWrites();
  expect(await outputsWrittenAfterActivation(serving.snapshot)).toEqual([]);
});
