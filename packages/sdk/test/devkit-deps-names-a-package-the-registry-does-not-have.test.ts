import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { upgradeDependencies } from '../src/deps/upgrade.ts';

/*
 * One dependency the registry does not have — unpublished, removed, private to another registry —
 * is one line of the plan, not the end of it: `devkit-deps` names it with the registry's answer and
 * plans every other dependency. Any other refusal of the registry still ends the run, because it
 * says nothing about one package and everything about the lookup.
 */

const temp = temporaryRoots();

function registry(missingStatus: number) {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const pathname = new URL(request.url).pathname;
      if (pathname === '/present/latest')
        return Response.json({ name: 'present', version: '2.0.0' });
      if (pathname === '/present')
        return Response.json({
          name: 'present',
          'dist-tags': { latest: '2.0.0' },
          versions: { '1.0.0': {}, '2.0.0': {} },
        });
      return new Response('{"error":"Not found"}', { status: missingStatus });
    },
  });
  return { url: `http://127.0.0.1:${server.port}/`, stop: () => server.stop(true) };
}

async function consumer(registryUrl: string): Promise<string> {
  const root = await temp('devkit-deps-missing-');
  await mkdir(root, { recursive: true });
  await writeFile(
    path.join(root, 'package.json'),
    `${JSON.stringify({ name: 'shop', private: true, dependencies: { gone: '^1.0.0', present: '^1.0.0' } }, null, 2)}\n`,
  );
  await writeFile(path.join(root, '.npmrc'), `registry=${registryUrl}\n`);
  return root;
}

const plan = async (root: string) =>
  upgradeDependencies({
    cwd: root,
    dryRun: true,
    environment: { HOME: await temp('devkit-deps-home-') },
  });

test('a package the registry answers 404 for is held with that answer, and the rest is planned', async () => {
  const served = registry(404);
  try {
    const root = await consumer(served.url);
    const result = await plan(root);
    expect(result.changes.map((change) => [change.packageName, change.to])).toEqual([
      ['present', '^2.0.0'],
    ]);
    expect(result.held).toEqual([
      {
        relativeManifestPath: 'package.json',
        section: 'dependencies',
        packageName: 'gone',
        spec: '^1.0.0',
        current: '1.0.0',
        reason: `the registry has no package gone: HTTP 404 (${served.url}gone); it stays as written`,
      },
    ]);
  } finally {
    served.stop();
  }
});

test('a registry refusal that is not 404 still ends the run, naming the package and the status', async () => {
  const served = registry(500);
  try {
    const root = await consumer(served.url);
    await expect(plan(root)).rejects.toThrow(
      'Registry lookup for gone returned HTTP 500',
    );
  } finally {
    served.stop();
  }
});
