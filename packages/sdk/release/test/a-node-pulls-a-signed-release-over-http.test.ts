import { expect, test } from 'bun:test';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { NodeUpdateSourceSchema } from '../src/node/update/contract.ts';
import { freezeNodeUpdateSource } from '../src/node/update/source.ts';
import { nodeUpdateHttpBase } from '../src/node/update/source-http.ts';
import { configured } from './fixtures/node-update-node.ts';

/*
 * A node pulls the signed store from one place that serves it as static files, so the publisher
 * needs no way into the node. Trust stays the node's key: the copy it takes is verified as the
 * local and SSH copies are, and a tampered byte, a foreign key or a store over budget are refused.
 */

const tempRoot = temporaryRoots();

/** A URL that carries a user and a password, built rather than written out. */
function withCredentials(url: string): string {
  const parsed = new URL(url);
  parsed.username = 'operator';
  parsed.password = 'not-a-secret';
  return parsed.href;
}

/** The node's origin served read-only over loopback HTTP, as a static file host would serve it. */
function serve(root: string) {
  const fetched: string[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const relative = decodeURIComponent(new URL(request.url).pathname).replace(
        /^\/store\//,
        '',
      );
      fetched.push(relative);
      const file = Bun.file(path.join(root, relative));
      return (await file.exists())
        ? new Response(file)
        : new Response('missing', { status: 404 });
    },
  });
  return { server, fetched, url: `http://127.0.0.1:${server.port}/store` };
}

test('a node takes the signed release from a static HTTP store and verifies it as its own', async () => {
  const node = await configured();
  const served = serve(node.originRoot);
  try {
    const destination = path.join(await tempRoot('http-source-'), 'copy');
    const frozen = await freezeNodeUpdateSource({
      source: NodeUpdateSourceSchema.parse({ kind: 'http', url: served.url }),
      destination,
      publicKeyPem: node.publicKeyPem,
    });
    expect(frozen.head.manifest.version).toBe('2.0.0');
    expect(frozen.bytes).toBeGreaterThan(0);
    /* Only the selected release is taken: the channel, its manifest and chain, and its objects. */
    expect(served.fetched).toContain('channels/stable.json');
    expect(served.fetched.every((file) => !file.startsWith('staging'))).toBeTrue();
    expect(await readdir(destination)).toContain('objects');
  } finally {
    served.server.stop(true);
  }
});

test('a tampered object, a foreign key and a release over budget are refused', async () => {
  const node = await configured();
  const served = serve(node.originRoot);
  try {
    const source = NodeUpdateSourceSchema.parse({ kind: 'http', url: served.url });
    const take = async (overrides: { publicKeyPem?: string; maxBytes?: number } = {}) =>
      freezeNodeUpdateSource({
        source: {
          ...source,
          ...(overrides.maxBytes ? { maxBytes: overrides.maxBytes } : {}),
        },
        destination: path.join(await tempRoot('http-source-refused-'), 'copy'),
        publicKeyPem: overrides.publicKeyPem ?? node.publicKeyPem,
      });
    await expect(take({ maxBytes: 64 })).rejects.toThrow('transfer-budget-exceeded');
    const foreign = await configured();
    await expect(take({ publicKeyPem: foreign.publicKeyPem })).rejects.toThrow(
      'source-verification',
    );
    /* One object of the release, changed on the server after it was signed. */
    const objects = path.join(node.originRoot, 'objects/sha256');
    const [prefix] = await readdir(objects);
    if (!prefix) throw new Error('fixture store has no objects');
    const [object] = await readdir(path.join(objects, prefix));
    if (!object) throw new Error('fixture store has no object');
    await writeFile(path.join(objects, prefix, object), 'changed after signing');
    await expect(take()).rejects.toThrow();
  } finally {
    served.server.stop(true);
  }
});

test('plain HTTP is accepted only from a loopback mirror, and a URL carries no credentials', async () => {
  expect(nodeUpdateHttpBase('https://releases.example.invalid/devkit').href).toBe(
    'https://releases.example.invalid/devkit/',
  );
  expect(nodeUpdateHttpBase('http://127.0.0.1:8080/store').href).toBe(
    'http://127.0.0.1:8080/store/',
  );
  expect(() => nodeUpdateHttpBase('http://releases.example.invalid/devkit')).toThrow(
    'node-update-source-insecure',
  );
  expect(() =>
    nodeUpdateHttpBase(withCredentials('https://releases.example.invalid/')),
  ).toThrow('node-update-source-url-refused');
  await mkdir(await tempRoot('http-source-schema-'), { recursive: true });
  expect(
    NodeUpdateSourceSchema.safeParse({ kind: 'http', url: 'ftp://example.invalid/' })
      .success,
  ).toBeFalse();
});
