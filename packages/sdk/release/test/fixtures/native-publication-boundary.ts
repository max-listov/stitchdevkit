import { expect, mock } from 'bun:test';
import native from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';
import type { DeploymentDatabaseRegistry } from '../../src/deployment/database-contract.ts';
import type { IndexState } from '../../src/node/observation/release-state-schema.ts';

// Run by a plain `bun` process, not a test runner: the script removes its own directory.
const tempRoot = temporaryRoots({ outsideRunner: 'caller-owns' });
const root = await tempRoot('devkit-native-publication-');
const phase = z.enum(['before', 'after']).parse(process.argv[2]);
const originalOpen = native.open;
let target = '';
let fault = false;
mock.module('node:fs/promises', () => ({
  ...native,
  open: async (...args: Parameters<typeof native.open>) => {
    const handle = await originalOpen(...args);
    return new Proxy(handle, {
      get(object, key) {
        if (key === 'sync')
          return async () => {
            if (
              fault &&
              ((phase === 'after' && args[0] === path.dirname(target)) ||
                (phase === 'before' && args[0] !== path.dirname(target)))
            )
              throw Object.assign(new Error('owning-publication-fault'), { code: 'EIO' });
            return object.sync();
          };
        const value = Reflect.get(object, key, object);
        return typeof value === 'function' ? value.bind(object) : value;
      },
    });
  },
}));
try {
  // biome-ignore lint/plugin: Isolated publication failure must initialize the owner after the native IO hook.
  const { writeEntries } = await import('../../src/deployment/database-registry.ts');
  // biome-ignore lint/plugin: Isolated publication failure must initialize the owner after the native IO hook.
  const { writeState } = await import('../../src/node/observation/release-state.ts');
  const registry: DeploymentDatabaseRegistry = {
    schema: 'deployment-databases/v2',
    revision: 0,
    entries: [],
  };
  const index: IndexState = {
    schema: 'node-release-observation-index/v1',
    sequence: 0,
    records: [],
    checkpoints: {},
    expiredCursors: [],
    expiredReferences: [],
    logCursors: {},
    liveLogCursors: {},
    duplicates: 0,
  };
  for (const kind of ['registry', 'index']) {
    target = path.join(
      root,
      kind === 'registry' ? 'deployment-databases.json' : 'index.json',
    );
    const write = (revision: number) =>
      kind === 'registry'
        ? writeEntries(root, { ...registry, revision }, [])
        : writeState(root, { ...index, sequence: revision });
    fault = false;
    await write(0);
    const prior = await native.readFile(target, 'utf8');
    fault = true;
    await expect(write(2)).rejects.toMatchObject(
      phase === 'after'
        ? { name: 'AtomicFilePublicationError', published: true, cause: { code: 'EIO' } }
        : { code: 'EIO' },
    );
    const bytes = await native.readFile(target, 'utf8');
    if (phase === 'before') expect(bytes).toBe(prior);
    else expect(bytes).not.toBe(prior);
  }
  console.log(
    JSON.stringify({ phase, causesPreserved: true, visibilityQualified: true }),
  );
} finally {
  await tempRoot.removeAll();
}
