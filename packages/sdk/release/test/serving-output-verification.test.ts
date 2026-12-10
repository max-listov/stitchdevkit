import { expect, test } from 'bun:test';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest, fileSha256 } from 'stitchdevkit';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { readReleaseMetadata, writeReleaseMetadata } from '../src/engine/metadata.ts';
import { verifyRelease } from '../src/engine/stages/verify.ts';
import { createActivationSetIdentity } from '../src/process/process-binding.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import {
  VERIFY_FIXTURE_PROCESS,
  verifyFixtureActivation,
  verifyFixtureIdentity,
  verifyFixtureMetadata,
  verifyReleaseStateFixture,
} from './fixtures/verify-release-state.ts';

async function servingFixture() {
  const f = await verifyReleaseStateFixture();
  await mkdir(path.join(f.fixedContext.releaseRoot, 'runtime'));
  const output = path.join(f.fixedContext.releaseRoot, 'runtime/worker.js');
  await rename(path.join(f.fixedContext.releaseRoot, 'worker.js'), output);
  const retainedProject = boundReleaseProject({
    ...f.options.project,
    processes: f.options.project.processes.map((process) => ({
      ...process,
      executable: 'runtime/worker.js',
      outputs: ['runtime'],
    })),
  });
  const context = { ...f.fixedContext, project: retainedProject };
  const fixed = await verifyFixtureIdentity(context, f.fixed.snapshot.pid);
  await verifyFixtureMetadata(
    context,
    verifyFixtureActivation({ sha: context.sha, ...fixed }),
  );
  const project = boundReleaseProject({
    ...f.options.project,
    processes: f.options.project.processes.map((process) => ({
      ...process,
      executable: 'new-runtime/worker.js',
      outputs: ['runtime', 'new-runtime'],
      // A future declaration cannot exempt the predecessor's executable from hashing.
      runtimeStatePaths: ['runtime/worker.js'],
    })),
  });
  const options = { ...f.options, project };
  const layout = createReleaseLayout(options);
  const metadata = await readReleaseMetadata(layout);
  return { ...f, fixed, options, layout, metadata, output };
}

test('standalone verification uses retained inventory without a stored activation plan', async () => {
  const f = await servingFixture();
  const before = await fileSha256(f.layout.metadataPath);
  const report = await verifyRelease(f.options, {}, { persistVerification: false });
  expect(
    Object.keys(report.processBindings[VERIFY_FIXTURE_PROCESS]?.outputs ?? {}),
  ).toEqual(['runtime']);
  expect(await fileSha256(f.layout.metadataPath)).toBe(before);
});

test('a future runtime-state exclusion cannot hide changed serving bytes', async () => {
  const f = await servingFixture();
  const original = await readFile(f.output);
  await writeFile(f.output, Buffer.concat([original, Buffer.from('\n// changed\n')]));
  await expect(verifyRelease(f.options, {})).rejects.toThrow(
    `Process runtime output digest changed: ${VERIFY_FIXTURE_PROCESS}`,
  );
});

test('a missing serving output is refused at its retained path', async () => {
  const f = await servingFixture();
  const root = path.dirname(f.output);
  await rename(root, `${root}.missing`);
  await expect(verifyRelease(f.options, {})).rejects.toThrow('runtime');
});

for (const fault of ['missing', 'extra', 'renamed', 'digest', 'foreign-generation']) {
  test(`standalone verification refuses ${fault} binding evidence`, async () => {
    const f = await servingFixture();
    const evidence = f.metadata.processActivation;
    const binding = evidence?.bindings[VERIFY_FIXTURE_PROCESS];
    if (!evidence || !binding?.runtimeGeneration)
      throw new Error('Fixture binding generation missing');
    const original = binding.outputs.runtime;
    if (!original) throw new Error('Fixture output digest missing');
    const outputs =
      fault === 'missing'
        ? {}
        : fault === 'extra'
          ? { ...binding.outputs, 'extra.js': original }
          : fault === 'renamed'
            ? { 'new-runtime/worker.js': original }
            : fault === 'digest'
              ? { runtime: 'f'.repeat(64) }
              : binding.outputs;
    const { digest: _digest, ...content } = binding.runtimeGeneration;
    const foreign = { ...content, sha: 'd'.repeat(40) };
    const bindings = {
      ...evidence.bindings,
      [VERIFY_FIXTURE_PROCESS]: {
        ...binding,
        outputs,
        ...(fault === 'foreign-generation'
          ? { runtimeGeneration: { ...foreign, digest: canonicalDigest(foreign) } }
          : {}),
      },
    };
    await writeReleaseMetadata(f.layout, {
      ...f.metadata,
      processActivation: {
        ...evidence,
        bindings,
        activationSet: createActivationSetIdentity({
          logicalReleaseSha: f.options.sha,
          bindings,
        }),
      },
    });
    await expect(verifyRelease(f.options, {})).rejects.toThrow(
      fault === 'foreign-generation'
        ? 'Runtime generation provenance differs'
        : fault === 'digest'
          ? 'Process runtime output digest changed'
          : 'Process binding outputs differ',
    );
  });
}

test('a deleted or additional process cannot redefine the retained inventory', async () => {
  const f = await servingFixture();
  const evidence = f.metadata.processActivation;
  if (!evidence) throw new Error('Fixture activation missing');
  await writeReleaseMetadata(f.layout, {
    ...f.metadata,
    processActivation: {
      ...evidence,
      selectedProcesses: [],
      actions: {},
      bindings: {},
      after: {},
      activationSet: createActivationSetIdentity({
        logicalReleaseSha: f.options.sha,
        bindings: {},
      }),
    },
  });
  await expect(verifyRelease(f.options, {})).rejects.toThrow(
    'Process action keys differ',
  );
  const bindings = { ...evidence.bindings, foreign: f.fixed.binding };
  await writeReleaseMetadata(f.layout, {
    ...f.metadata,
    processActivation: {
      ...evidence,
      bindings,
      activationSet: createActivationSetIdentity({
        logicalReleaseSha: f.options.sha,
        bindings,
      }),
    },
  });
  await expect(verifyRelease(f.options, {})).rejects.toThrow(
    'Historical runtime generation is unproven: foreign',
  );
});
