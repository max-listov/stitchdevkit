import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { deploymentRootRegistryFile } from '../../packages/sdk/release/src/deployment/root-registry-file.ts';
import { hostAppsPlatformPaths } from '../../packages/sdk/release/src/host-apps/paths.ts';

/** Where nothing a real node deploys lives, and where every test root does. */
const TEMPORARY_BASES = [
  '/tmp',
  '/var/tmp',
  '/private/tmp',
  '/var/folders',
  '/private/var',
];

/**
 * The part of a registry of deployment roots the guard reads. The machine's registry may have been
 * written by any DevKit, so this reads loosely what the strict registry schema owns.
 */
const RealRegistrySchema = z.looseObject({
  deployments: z
    .array(
      z.looseObject({
        identity: z
          .looseObject({
            projectId: z.string().optional(),
            deploymentId: z.string().optional(),
            environment: z.string().optional(),
          })
          .optional(),
        runtimeRoot: z.unknown().optional(),
      }),
    )
    .optional(),
});

/** The registry of deployment roots of the machine itself, named by its own root, not by a default. */
export function realNodeRegistryFile(): string {
  return deploymentRootRegistryFile(hostAppsPlatformPaths({ targetRoot: '/' }).stateRoot);
}

/**
 * The deployments a registry holds under a temporary directory, as `<identity> → <root>`.
 *
 * A real deployment is never rooted under a temporary directory, and every test root is, so an
 * entry there is a test that filed its fixture into a node. A missing registry holds none. One this
 * account cannot read is one it cannot write either: the ordinary lanes run without root and the
 * registry is root's, so there is nothing for them to have touched.
 */
export async function temporaryDeploymentsIn(file: string): Promise<string[]> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (cause) {
    const code =
      typeof cause === 'object' && cause !== null ? Reflect.get(cause, 'code') : null;
    if (code === 'ENOENT' || code === 'EACCES') return [];
    throw cause;
  }
  const registry = RealRegistrySchema.parse(JSON.parse(text));
  return (registry.deployments ?? [])
    .filter(({ runtimeRoot }) =>
      TEMPORARY_BASES.some(
        (base) =>
          typeof runtimeRoot === 'string' &&
          path.resolve(runtimeRoot).startsWith(`${base}${path.sep}`),
      ),
    )
    .map(
      ({ identity, runtimeRoot }) =>
        `${identity?.projectId}/${identity?.deploymentId}/${identity?.environment} → ${runtimeRoot}`,
    );
}

/** Refuses a run after which the machine's node registry holds a test's deployment. */
export async function refuseTestDeploymentsInTheRealNode(
  file: string = realNodeRegistryFile(),
): Promise<void> {
  const filed = await temporaryDeploymentsIn(file);
  if (filed.length > 0)
    throw new Error(
      `test-filed-into-real-node: ${file} holds deployments rooted in temporary directories (${filed.join('; ')}); a test reached this machine's node state instead of its own root. Remove them with the package's retirement under the registry lock, and give the test's node a root of its own`,
    );
}
