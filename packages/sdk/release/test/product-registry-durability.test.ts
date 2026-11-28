import { expect, test } from 'bun:test';
import path from 'node:path';
import { canonicalDigest } from 'stitchdevkit';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';
import { ProductReleaseSchema } from '../src/product/product-release-contract.ts';

const tempRoot = temporaryRoots();

test('registry retries a post-install failure through a fresh durability barrier', async () => {
  const root = await tempRoot('product-registry-durable-');
  const sha = 'a'.repeat(40);
  const inputDigest = canonicalDigest({});
  const release = ProductReleaseSchema.parse({
    schema: 'product-release/v1',
    unit: {
      id: 'example',
      kind: 'package',
      manifest: 'package.json',
      tagPrefix: 'v',
      changelog: 'CHANGELOG.md',
      shippingPaths: ['src'],
      targets: ['linux-x64'],
      members: [],
      zeroMajorBreaking: 'minor',
    },
    version: '1.0.0',
    tag: 'v1.0.0',
    identity: {
      schema: 'release-identity/v1',
      sha,
      inputDigest,
      digest: canonicalDigest({ sha, inputDigest }),
    },
    shippingDigest: 'b'.repeat(64),
    notes: 'First complete package release.',
    impact: { kind: 'patch', audience: [], migration: '' },
  });
  const request = {
    registryFile: path.join(root, 'registry.json'),
    release,
    artifact: {
      target: 'linux-x64',
      platform: { os: 'linux', arch: 'x64', runtime: 'bun' },
      outputs: { 'app.js': { sha, digest: 'c'.repeat(64) } },
    },
  };
  // Fault injection lives in a separate process, never in shared Bun module state.
  const script = `
      import { AtomicFilePublicationError, writeFileAtomic } from 'stitchkit/files';
      import { createDurableFileStore, durableFiles } from './packages/sdk/src/durable-file.ts';
      import { initializeProductReleaseRegistry, publishProductRelease } from './packages/sdk/release/src/product/product-release-registry.ts';
      const request = JSON.parse(await new Response(Bun.stdin.stream()).text());
      await initializeProductReleaseRegistry(request.registryFile);
      const originalReplace = durableFiles.replace;
      const originalSync = durableFiles.sync;
      const publicationFailure = new AtomicFilePublicationError('directory-sync', new Error('injected publication directory sync'));
      durableFiles.replace = createDurableFileStore(async (file, bytes, options) => {
        if (options.durability !== 'directory') throw new Error('registry omitted publication barrier');
        await writeFileAtomic(file, bytes, {...options, durability:'file'});
        throw publicationFailure;
      }).replace;
      try { await publishProductRelease(request); throw new Error('first call acknowledged'); }
      catch (error) { if (error !== publicationFailure || error.published !== true) throw error; }
      durableFiles.replace = originalReplace;
      let barriers = 0;
      durableFiles.sync = async () => { barriers++; throw new Error('injected retry barrier'); };
      try { await publishProductRelease(request); throw new Error('retry acknowledged'); }
      catch (error) { if (error.message !== 'injected retry barrier') throw error; }
      durableFiles.sync = async (file) => { barriers++; await originalSync(file); };
      const result = await publishProductRelease(request);
      console.log(JSON.stringify({barriers, artifacts: result.artifacts.length}));
    `;
  const {
    exitCode: code,
    stdout: output,
    stderr: error,
  } = await runProcess(['bun', '-e', script], path.resolve(devkitPackageRoot, '../..'), {
    stdin: new TextEncoder().encode(JSON.stringify(request)),
    timeoutMs: 15_000,
  });
  expect({ code, error }).toEqual({ code: 0, error: '' });
  expect(JSON.parse(output)).toEqual({ barriers: 2, artifacts: 1 });
});
