#!/usr/bin/env bun
import { readFile, readlink } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { canonicalJson, GitShaSchema, orNullWhenAbsent } from '../../../src/index.ts';
import { PortVariableKeySchema } from '../contract/port-variable.ts';
import { ProductionRuntimeManifestSchema } from '../contract/runtime-manifest.ts';
import { RUNTIME_MANIFEST_RELATIVE_PATH } from '../engine/owned-release-paths.ts';
import {
  DEFAULT_HOST_APPS_CATALOG_FILE,
  registerHostAppsDeployment,
} from '../host-apps/catalog.ts';
import { hostAppsPlatformPaths } from '../host-apps/paths.ts';
import { runNodeCommandMain } from '../node/commands/answer.ts';
import {
  NodeCliUsageError,
  nodeOption,
  parseFixedNodeReleaseArguments,
} from '../node/release/cli-arguments.ts';
import {
  digestRuntimeManifestSource,
  readActiveRuntimeManifestSet,
} from '../runtime/manifest-registry.ts';
import {
  type DeploymentAdoptionOutcome,
  describeDeploymentAdoption,
  importDeploymentPlacement,
} from './adoption.ts';

/**
 * Put a deployment the node is already running into the catalog.
 *
 * Registration lives inside manifest publication, which happens after a release
 * verifies. That is the right order for a release — and it left one state
 * unreachable: an application whose first release failed after activation is
 * serving production and is in no catalog, so `apps` is silent about it, boot
 * reconciliation does not manage it, the release lane carries nothing, and the
 * only way anybody could see the row was a hand-built bridge onto the machine.
 * The catalog could only be entered through a clean first release that, for
 * that application, never happened.
 *
 * What makes this safe is what it registers: the manifest of the release the
 * node's `current` link actually points at. The catalog is desired state, so
 * registering a hope would be a promise the node then tries to keep — boot
 * reconcile would start an unverified release. Registering what is already
 * serving promises nothing new; it writes down a fact the machine has been
 * living with unrecorded.
 *
 * `current` is a link anybody with the root's permissions can move, and the
 * accepted registry beside it is what the release engine itself wrote when a
 * release was accepted. When the registry has accepted a release for this
 * identity, `current` must name that one, with the same bytes; a disagreement is
 * refused with both, because registering the link would put an unaccepted
 * release into desired state. A registry with nothing for the identity is the
 * case this command exists for — a first release that failed after activation —
 * and `current` is then the only statement there is.
 *
 * It writes down the *ownership* too, and that half had no entry point at all.
 * The placement importer was implemented, covered and exported, and
 * called from nowhere: one reference in the whole tree, the re-export. So on a
 * machine with a history every placement was, as far as the registry was
 * concerned, unowned — and the registry is the sole authority on which
 * deployment holds which port, which means the allocator was free to hand a
 * running deployment's port to a new one. Measured from outside: four registry
 * readers answering `revision: 0` with empty arrays on a node running five
 * placements, which reads as "this node cannot answer" rather than "nothing
 * here is registered".
 *
 * The ports are named by the operator rather than discovered. A socket scan is
 * not evidence of ownership — that is the inference the registry exists to
 * replace — and the environment file that holds the real values belongs to the
 * project, not to the node. So the node writes down what it is told, and
 * refuses when the registry already says otherwise.
 */
const DeploymentRegisterResultSchema = z.strictObject({
  schema: z.literal('deployment-register/v1'),
  identity: z.object({}).loose(),
  runtimeRoot: z.string().startsWith('/'),
  releaseSha: GitShaSchema,
  revision: z.number().int().nonnegative(),
  /** What the ownership registry was told, one entry per import. */
  ownership: z.array(z.object({}).loose()).default([]),
});
type DeploymentRegisterResult = z.infer<typeof DeploymentRegisterResultSchema>;

export async function registerServingDeployment(input: {
  runtimeRoot: string;
  catalogFile: string;
  registeredAt?: string;
  /** Where this node keeps ownership; absent means only the catalog is written. */
  stateRoot?: string;
  ports?: ReadonlyArray<{ variable: string; port: number }>;
}): Promise<DeploymentRegisterResult> {
  const runtimeRoot = path.resolve(input.runtimeRoot);
  const currentLink = path.join(runtimeRoot, 'current');
  const target = await orNullWhenAbsent(() => readlink(currentLink));
  if (target === null) {
    throw new Error(
      `deployment-not-serving: ${currentLink} does not point at a release, so there is nothing this node is already running to register.`,
    );
  }
  const releaseRoot = path.resolve(path.dirname(currentLink), target);
  const manifestFile = path.join(releaseRoot, RUNTIME_MANIFEST_RELATIVE_PATH);
  const raw = await orNullWhenAbsent(() => readFile(manifestFile, 'utf8'));
  if (raw === null) {
    throw new Error(
      `deployment-manifest-absent: ${manifestFile}. The serving release carries no runtime manifest, so what it is supposed to be is not written down anywhere.`,
    );
  }
  const manifest = ProductionRuntimeManifestSchema.parse(JSON.parse(raw));
  if (manifest.releaseSha !== path.basename(releaseRoot)) {
    throw new Error(
      `deployment-manifest-mismatch: ${manifestFile} names ${manifest.releaseSha} inside ${path.basename(releaseRoot)}.`,
    );
  }
  const accepted = (await readActiveRuntimeManifestSet(runtimeRoot)).manifests.find(
    (entry) => canonicalJson(entry.identity) === canonicalJson(manifest.identity),
  );
  if (
    accepted &&
    (accepted.releaseSha !== manifest.releaseSha ||
      accepted.manifestSha256 !== digestRuntimeManifestSource(raw))
  ) {
    throw new Error(
      `deployment-current-not-accepted: ${currentLink} serves ${manifest.releaseSha} (manifest ${digestRuntimeManifestSource(raw)}), but the accepted registry of ${runtimeRoot} names ${accepted.releaseSha} (manifest ${accepted.manifestSha256}) for ${manifest.identity.projectId}/${manifest.identity.deploymentId}/${manifest.identity.environment}.`,
    );
  }
  /*
   * Ownership before the catalog. A refused import means the registry already
   * says something else about this root or this port, and a catalog row written
   * beside a refused ownership statement is two answers to one question.
   */
  const ownership: DeploymentAdoptionOutcome[] = [];
  if (input.stateRoot) {
    const ports = input.ports?.length ? input.ports : [null];
    for (const port of ports) {
      const outcome = await importDeploymentPlacement({
        stateRoot: input.stateRoot,
        placement: { identity: manifest.identity, runtimeRoot, port },
      });
      if (outcome.status === 'refused') {
        throw new Error(describeDeploymentAdoption(outcome));
      }
      ownership.push(outcome);
    }
  }
  const catalog = await registerHostAppsDeployment({
    catalogFile: input.catalogFile,
    runtimeRoot,
    manifest,
    ...(input.registeredAt ? { registeredAt: input.registeredAt } : {}),
  });
  return DeploymentRegisterResultSchema.parse({
    schema: 'deployment-register/v1',
    identity: manifest.identity,
    runtimeRoot,
    releaseSha: manifest.releaseSha,
    revision: catalog.revision,
    ownership,
  });
}

/** `NAME=8080,OTHER=9090`, refused rather than guessed at when it is not that. */
export function parseDeclaredPorts(
  value: string,
): Array<{ variable: string; port: number }> {
  return value
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => {
      const [variable, port, ...rest] = entry.split('=');
      const declared = z
        .strictObject({
          variable: PortVariableKeySchema,
          port: z.coerce.number().int().min(1).max(65_535),
        })
        .safeParse({ variable, port });
      if (!declared.success || rest.length > 0)
        throw new NodeCliUsageError(
          `--ports takes VARIABLE=port pairs separated by commas, not ${JSON.stringify(entry)}`,
          null,
        );
      return declared.data;
    });
}

export async function runDeploymentRegister(input: {
  args: string[];
  catalogFile?: string;
  stateRoot?: string;
  write?: (value: string) => void;
}): Promise<number> {
  const options = parseFixedNodeReleaseArguments(input.args, {
    '--runtime-root': 'string',
    '--ports': 'string',
  });
  const runtimeRoot = options['--runtime-root'];
  if (typeof runtimeRoot !== 'string') {
    throw new NodeCliUsageError(
      'deployment-register requires --runtime-root <path>',
      null,
    );
  }
  const ports =
    options['--ports'] === undefined
      ? []
      : parseDeclaredPorts(nodeOption(z.string(), options, '--ports'));
  const result = await registerServingDeployment({
    runtimeRoot,
    stateRoot: input.stateRoot ?? hostAppsPlatformPaths({}).stateRoot,
    ports,
    catalogFile:
      input.catalogFile ??
      (hostAppsPlatformPaths({}).platform === 'linux'
        ? DEFAULT_HOST_APPS_CATALOG_FILE
        : path.join(hostAppsPlatformPaths({}).stateRoot, 'catalog.json')),
  });
  (input.write ?? console.log)(JSON.stringify(result));
  return 0;
}

if (import.meta.main)
  await runNodeCommandMain(
    'deployment-register',
    () => runDeploymentRegister({ args: Bun.argv.slice(2) }),
    { exit: true },
  );
