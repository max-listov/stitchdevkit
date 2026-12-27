import path from 'node:path';
import type { DeploymentRouteLogInventory } from '../../contract/route-logging.ts';
import { parseNginxTestFailure } from '../../foreign-text/nginx.ts';
import {
  type AdmittedRoute,
  type ApplyDeploymentRouteInput,
  isRefusal,
  type RouteRefusal,
  refusal,
} from './apply-input.ts';
import {
  readInstalledRouteBindingReasons,
  verifyRouteProxyAliases,
} from './binding-verification.ts';
import { restoreDeploymentRoute } from './driver.ts';
import {
  describeForeignChange,
  type ForeignConfigFingerprint,
  foreignConfigFingerprint,
} from './fingerprint.ts';
import { routeCertificateFiles } from './issued-certificate.ts';
import { verifyInstalledRouteLogging } from './logging.ts';
import type { DeploymentRouteOutcome } from './plan.ts';
import { prepareRouteCheckpoint } from './predecessor.ts';
import { recordNodeRouteGroup } from './registry.ts';
import { renderRouteLogging } from './route-logging.ts';
import { certificatePathsExpectedToChange } from './route-tls.ts';
import {
  type DeploymentRouteCheckpoint,
  NodeRouteFragmentSchema,
  RETIRED_NODE_ROUTE_CONTENTS,
  routeBindingDestination,
} from './schema.ts';

/** What the stages that run under the node reload lock share. */
interface RouteInstallation {
  input: ApplyDeploymentRouteInput;
  admitted: AdmittedRoute;
  rendered: { contents: string; sha256: string; upstream: string };
  file: string;
  expectedForeign: ForeignConfigFingerprint;
}

function routesOf(installation: RouteInstallation) {
  const { role, binding } = installation.admitted.plan;
  return [{ role, binding }, ...(installation.input.companions ?? [])];
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The foreign tree must be the one this release decided to proceed against. */
async function fenceForeignConfig(
  installation: RouteInstallation,
): Promise<{ effectiveText: string; foreign: ForeignConfigFingerprint } | RouteRefusal> {
  const { input, admitted, expectedForeign } = installation;
  const effective = await input.driver.effectiveConfig();
  if (effective.status === 'unavailable')
    return refusal(
      'effective-config-unavailable',
      'nginx did not produce an effective configuration to fence against.',
    );
  const foreign = foreignConfigFingerprint(
    effective.text,
    admitted.includeRoot,
    certificatePathsExpectedToChange(
      routeCertificateFiles(admitted.plan.role.tls, admitted.plan.binding.domains),
    ),
  );
  if (expectedForeign.sha256 !== foreign.sha256)
    return refusal(
      'foreign-config-changed',
      'Part of the nginx tree this node does not own changed since it was fingerprinted.',
      describeForeignChange(expectedForeign, foreign),
    );
  const aliasReasons = verifyRouteProxyAliases({
    routes: routesOf(installation),
    effectiveText: effective.text,
    ...(admitted.domainPolicy ? { domainPolicy: admitted.domainPolicy } : {}),
  });
  if (aliasReasons.length)
    return refusal('fragment-unverifiable', aliasReasons.join('; '));
  return { effectiveText: effective.text, foreign };
}

function checkpointRoute(installation: RouteInstallation, effectiveText: string) {
  const { input, admitted, rendered, file } = installation;
  return prepareRouteCheckpoint({
    file,
    includeRoot: admitted.includeRoot,
    identity: input.identity,
    driver: input.driver,
    effectiveText,
    installedSha256: rendered.sha256,
    ...(input.stateRoot ? { stateRoot: input.stateRoot } : {}),
    domains: admitted.plan.binding.domains,
    upstreams: [
      rendered.upstream,
      ...(input.companions ?? []).map((one) => routeBindingDestination(one.binding)),
    ],
    domainAccepted: admitted.domainPolicy !== null,
    ...(input.predecessor ? { predecessor: input.predecessor } : {}),
  });
}

async function prepareOwnedLogSources(
  installation: RouteInstallation,
): Promise<RouteRefusal | null> {
  const { input, admitted } = installation;
  const { logging } = admitted.plan.role;
  if (!logging || !input.ownership.logging || !input.driver.prepareLogSources)
    return null;
  try {
    await input.driver.prepareLogSources(
      renderRouteLogging({
        identity: input.identity,
        routeId: admitted.loggingRouteId,
        policy: logging,
        ownership: input.ownership.logging,
      }).sources,
      { logRoot: input.ownership.logging.logRoot },
    );
    return null;
  } catch (error) {
    return refusal('logging-writer-unavailable', messageOf(error));
  }
}

/** Write the retired fragments and ours, then ask nginx. A write that throws restores. */
async function writeAndTest(
  installation: RouteInstallation,
  checkpoint: DeploymentRouteCheckpoint,
  restore: (reload?: boolean) => Promise<void>,
): Promise<RouteRefusal | null> {
  const { input, admitted, rendered, file } = installation;
  let test: Awaited<ReturnType<typeof input.driver.test>>;
  try {
    for (const retired of checkpoint.retired ?? [])
      await input.driver.writeFragment(
        retired.file,
        retired.installedContents ?? RETIRED_NODE_ROUTE_CONTENTS,
      );
    await input.driver.writeFragment(file, rendered.contents);
    test = await input.driver.test();
  } catch (error) {
    await restore(false);
    return refusal('fragment-unverifiable', messageOf(error));
  }
  if (test.ok) return null;
  await restore(false);
  const ours = parseNginxTestFailure(test.message).files.some((failed) => {
    const inside = path.relative(admitted.includeRoot, failed);
    return inside !== '' && !inside.startsWith('..') && !path.isAbsolute(inside);
  });
  return refusal(
    ours ? 'config-test-failed-ours' : 'config-test-failed-foreign',
    test.message,
  );
}

async function verifyBindings(
  installation: RouteInstallation,
  restore: (reload?: boolean) => Promise<void>,
): Promise<RouteRefusal | null> {
  const { input, admitted, rendered, file } = installation;
  if (!admitted.domainPolicy) return null;
  const reasons = await readInstalledRouteBindingReasons({
    file,
    contents: rendered.contents,
    routes: routesOf(installation),
    domainPolicy: admitted.domainPolicy,
    driver: input.driver,
  });
  if (!reasons.length) return null;
  await restore(false);
  return refusal('fragment-unverifiable', reasons.join('; '));
}

/**
 * The window this closes is the worst one available: a reload that throws
 * used to leave our new bytes on disk with nothing restored, so the route
 * applied at the next reload somebody else triggered — new route, old
 * process, and the moment of application chosen by a stranger.
 */
async function reloadOrRestore(
  installation: RouteInstallation,
  restore: (reload?: boolean) => Promise<void>,
): Promise<RouteRefusal | null> {
  const { driver } = installation.input;
  try {
    await driver.reload();
    return null;
  } catch (error) {
    // tolerates: a restore or its verification that fails; the refusal below reports the previous bytes as not verified after restore.
    const restored = await restore(false)
      .then(() => driver.test())
      .then((verdict) => verdict.ok)
      .catch(() => false);
    return refusal(
      'reload-failed',
      `${messageOf(error)} — previous bytes ${
        restored ? 'restored and verified' : 'could not be verified after restore'
      }.`,
    );
  }
}

async function inventoryRouteLogging(
  installation: RouteInstallation,
  restore: (reload?: boolean) => Promise<void>,
): Promise<{ logging?: DeploymentRouteLogInventory } | RouteRefusal> {
  const { input, admitted } = installation;
  const { logging } = admitted.plan.role;
  if (!logging || !input.ownership.logging || !input.stateRoot) return {};
  try {
    return {
      logging: await verifyInstalledRouteLogging({
        identity: input.identity,
        routeId: admitted.loggingRouteId,
        domains: admitted.plan.binding.domains,
        policy: logging,
        ownership: input.ownership.logging,
        driver: input.driver,
        stateRoot: input.stateRoot,
        ...(input.now ? { now: input.now } : {}),
      }),
    };
  } catch (error) {
    await restore();
    return refusal('logging-inventory-unverified', messageOf(error));
  }
}

async function recordInstalledFragment(
  installation: RouteInstallation,
  logging: DeploymentRouteLogInventory | undefined,
) {
  const { input, admitted, rendered, file } = installation;
  const { role, binding, exposure } = admitted.plan;
  const fragment = NodeRouteFragmentSchema.parse({
    schema: 'node-route-fragment/v1',
    identity: input.identity,
    routeId: role.id,
    file,
    sha256: rendered.sha256,
    exposure,
    bindAddress: admitted.bindAddress,
    domains: binding.domains,
    listeners: binding.listeners,
    upstream: rendered.upstream,
    certificate: admitted.certificate,
    ...(logging ? { logging } : {}),
  });
  if (input.stateRoot) {
    // Observation is recorded while the reload lock still fences this composition.
    // A write failure degrades the witness; it does not undo verified routing.
    await recordNodeRouteGroup({
      stateRoot: input.stateRoot,
      fragments: [input.plan, ...(input.companions ?? [])]
        .filter((one) => one.kind === 'route')
        .map((one) => ({
          ...fragment,
          routeId: one.role.id,
          upstream: routeBindingDestination(one.binding),
        })),
    }).catch((cause: unknown) => console.error('node-route-record-failed', cause));
  }
  return fragment;
}

/** Fence, checkpoint, write, test, verify, reload and record — all under the node reload lock. */
export async function installUnderLock(
  installation: RouteInstallation,
): Promise<DeploymentRouteOutcome> {
  const { input } = installation;
  const fenced = await fenceForeignConfig(installation);
  if (isRefusal(fenced)) return fenced;
  const prepared = await checkpointRoute(installation, fenced.effectiveText);
  if ('status' in prepared) return prepared;
  const { checkpoint } = prepared;
  const restore = (reload = true) =>
    restoreDeploymentRoute({
      driver: input.driver,
      checkpoint,
      reload,
      lock: (action) => action(),
    });
  await input.beforeInstall?.(checkpoint);
  const refusals = [
    () => prepareOwnedLogSources(installation),
    () => writeAndTest(installation, checkpoint, restore),
    () => verifyBindings(installation, restore),
    () => reloadOrRestore(installation, restore),
  ];
  for (const stage of refusals) {
    const refused = await stage();
    if (refused) return refused;
  }
  const inventory = await inventoryRouteLogging(installation, restore);
  if (isRefusal(inventory)) return inventory;
  const fragment = await recordInstalledFragment(installation, inventory.logging);
  return { status: 'installed', fragment, checkpoint, foreign: fenced.foreign };
}
