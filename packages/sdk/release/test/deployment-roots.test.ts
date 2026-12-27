import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { deploymentRootRegistryFile } from '../src/deployment/root-registry-file.ts';
import {
  assignDeploymentRoot,
  describeDeploymentRootConflict,
  inspectDeploymentRoot,
  issuedDeploymentRoot,
  readDeploymentRootRegistry,
} from '../src/deployment/roots.ts';

const tempRoot = temporaryRoots();

async function stateRoot(): Promise<string> {
  const root = await tempRoot('devkit-deployment-roots-');
  return root;
}

const deployment = (
  deploymentId: string,
  environment: string,
): ReleaseObservationIdentity => ({
  schemaVersion: 1,
  projectId: 'example',
  deploymentId,
  environment,
});

describe('deployment roots', () => {
  test('issues a root derived from the deployment key alone', () => {
    expect(
      issuedDeploymentRoot({
        base: '/srv',
        identity: deployment('primary', 'production'),
      }),
    ).toBe('/srv/example-primary-production');
  });

  test('assigns the same root to the same deployment every time', async () => {
    const root = await stateRoot();
    const identity = deployment('primary', 'production');

    const first = await assignDeploymentRoot({ stateRoot: root, identity });
    const second = await assignDeploymentRoot({ stateRoot: root, identity });

    expect(first).toEqual({
      status: 'assigned',
      runtimeRoot: '/srv/example-primary-production',
      origin: 'issued',
    });
    expect(second).toEqual(first);
    expect((await readDeploymentRootRegistry(root)).deployments).toHaveLength(1);
  });

  /*
   * The failure this exists to prevent: two deployments of one project sharing a
   * release root, where the second silently overwrites the first one's active
   * release because `current` is derived from that root.
   */
  test('gives two deployments of one project different roots', async () => {
    const root = await stateRoot();

    const production = await assignDeploymentRoot({
      stateRoot: root,
      identity: deployment('primary', 'production'),
    });
    const preview = await assignDeploymentRoot({
      stateRoot: root,
      identity: deployment('primary', 'preview'),
    });

    expect(production.status).toBe('assigned');
    expect(preview.status).toBe('assigned');
    if (production.status !== 'assigned' || preview.status !== 'assigned') {
      throw new Error('unreachable');
    }
    expect(production.runtimeRoot).not.toBe(preview.runtimeRoot);
  });

  test('refuses a declared root another deployment already owns', async () => {
    const root = await stateRoot();
    await assignDeploymentRoot({
      stateRoot: root,
      identity: deployment('primary', 'production'),
      declaredRoot: '/srv/example',
    });

    const requested = {
      stateRoot: root,
      identity: deployment('primary', 'preview'),
      declaredRoot: '/srv/example/',
    };
    const inspected = inspectDeploymentRoot({
      ...requested,
      registry: await readDeploymentRootRegistry(root),
    });
    const conflict = await assignDeploymentRoot(requested);

    expect(conflict).toEqual(inspected);
    expect(conflict).toMatchObject({
      status: 'root-owned-by-another-deployment',
      runtimeRoot: '/srv/example',
    });
    if (conflict.status !== 'root-owned-by-another-deployment')
      throw new Error('unreachable');
    expect(describeDeploymentRootConflict(conflict)).toContain('already belongs to');
    /* The refusal leaves the registry exactly as it was. */
    expect((await readDeploymentRootRegistry(root)).deployments).toHaveLength(1);
  });

  /* Importing an existing placement must not move a single byte. */
  test('adopts the path an existing placement already lives at', async () => {
    const root = await stateRoot();
    const identity = deployment('primary', 'production');

    const imported = await assignDeploymentRoot({
      stateRoot: root,
      identity,
      declaredRoot: '/srv/legacy-path',
    });
    const later = await assignDeploymentRoot({ stateRoot: root, identity });

    expect(imported).toEqual({
      status: 'assigned',
      runtimeRoot: '/srv/legacy-path',
      origin: 'declared',
    });
    /* A later call without the declaration keeps the imported path. */
    expect(later).toEqual(imported);
  });

  test('refuses a corrupt registry instead of starting a new one', async () => {
    const root = await stateRoot();
    await writeFile(deploymentRootRegistryFile(root), '{ not json');

    await expect(readDeploymentRootRegistry(root)).rejects.toThrow(/registry-corrupt/);
  });
});

describe('deployment root writes are serialized', () => {
  /* An issued root is ownership, so two callers must not each believe they hold it. */
  test('two concurrent assignments do not lose one of the roots', async () => {
    const root = await stateRoot();

    await Promise.all(
      ['production', 'preview'].map((environment) =>
        assignDeploymentRoot({
          stateRoot: root,
          identity: {
            schemaVersion: 1,
            projectId: 'shop',
            deploymentId: 'primary',
            environment,
          },
        }),
      ),
    );

    expect((await readDeploymentRootRegistry(root)).deployments).toHaveLength(2);
  });
});
