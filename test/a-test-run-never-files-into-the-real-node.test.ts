import { expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  realNodeRegistryFile,
  temporaryDeploymentsIn,
} from './fixtures/real-node-registry.ts';
import { runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

/*
 * A release test once filed its fixture's root into the machine's own registry of deployment
 * roots, and every later run of it took the root a finished run had left. Every test file now ends
 * by reading that registry (`test/scratch-preload.ts`); this proves the reading turns such an entry
 * into a red run, and that an ordinary deployment does not.
 */

const tempRoot = temporaryRoots();
const PRELOAD = path.resolve(import.meta.dir, 'scratch-preload.ts');

async function registryHolding(root: string, runtimeRoot: string): Promise<string> {
  const file = path.join(root, 'deployment-roots.json');
  await writeFile(
    file,
    JSON.stringify({
      schema: 'deployment-roots/v1',
      revision: 1,
      deployments: [
        {
          identity: {
            schemaVersion: 1,
            projectId: 'fixture',
            deploymentId: 'primary',
            environment: 'production',
          },
          runtimeRoot,
          origin: 'declared',
          assignedAt: '2026-12-08T00:00:00.000Z',
        },
      ],
    }),
  );
  return file;
}

async function runAgainst(registry: string, root: string) {
  const file = path.join(root, 'an-ordinary-case.test.ts');
  await writeFile(file, "import { test } from 'bun:test';\ntest('passes', () => {});\n");
  return await runProcess(
    [process.execPath, 'test', '--preload', PRELOAD, file],
    path.dirname(PRELOAD),
    { environmentWith: { DEVKIT_TEST_REAL_NODE_REGISTRY: registry } },
  );
}

test('a run after which the node registry holds a temporary root is red, naming the entry', async () => {
  const root = await tempRoot('real-node-registry-');
  const run = await runAgainst(
    await registryHolding(root, '/tmp/devkit-deploy-loopback-x/apps/fixture'),
    root,
  );
  expect(run.exitCode).not.toBe(0);
  expect(`${run.stdout}\n${run.stderr}`).toContain('test-filed-into-real-node: ');
  expect(`${run.stdout}\n${run.stderr}`).toContain(
    'fixture/primary/production → /tmp/devkit-deploy-loopback-x/apps/fixture',
  );
}, 120_000);

test('a registry of real deployments, or none at all, leaves the run green', async () => {
  const root = await tempRoot('real-node-registry-');
  const run = await runAgainst(await registryHolding(root, '/srv/fixture'), root);
  expect(run.exitCode).toBe(0);
  expect(await temporaryDeploymentsIn(path.join(root, 'absent.json'))).toEqual([]);
}, 120_000);

test('this machine’s registry holds no test deployment now', async () => {
  expect(await temporaryDeploymentsIn(realNodeRegistryFile())).toEqual([]);
});
