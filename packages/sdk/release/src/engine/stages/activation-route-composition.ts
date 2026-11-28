import { canonicalJson } from '../../../../src/index.ts';
import type { ReleaseProject } from '../../contract/project.ts';
import type { RuntimeRoute } from '../../contract/routing.ts';
import type {
  ProductionRuntimeManifest,
  ProductionRuntimeTarget,
} from '../../contract/runtime-manifest.ts';
import type { ReleaseProcessBinding } from '../../process/process-binding.ts';
import { readProductionRuntimeManifest } from '../../runtime/manifest.ts';
import { createReleaseLayout, type ReleaseLayout } from '../layout.ts';
import type { ReleaseOptions } from '../options-schema.ts';

function targetProcess(
  project: ReleaseProject,
  target: ProductionRuntimeTarget,
): string | undefined {
  if (target.kind === 'pm2') return target.processName;
  const supervisor = project.processSupervisor.runtimeBindings;
  if (target.kind !== 'systemd' || supervisor?.kind !== 'systemd') return undefined;
  return Object.entries(supervisor.processes).find(
    ([, binding]) => binding.unit === target.unit,
  )?.[0];
}

function routesForProcess(input: {
  project: ReleaseProject;
  manifest: ProductionRuntimeManifest;
  name: string;
  binding: ReleaseProcessBinding;
}): RuntimeRoute[] {
  const targets = new Set(
    input.manifest.targets
      .filter(
        (target) =>
          input.binding.observationIdentity?.targetId === target.id ||
          targetProcess(input.project, target) === input.name,
      )
      .map((target) => target.id),
  );
  return input.manifest.routes.filter((route) => targets.has(route.targetId));
}

/** Only selected processes take routes from the candidate; retained bindings keep their sealed routes. */
export async function resolveActivationRouteComposition(input: {
  options: ReleaseOptions;
  layout: ReleaseLayout;
  bindings: Record<string, ReleaseProcessBinding>;
  selectedProcesses: readonly string[];
}): Promise<{ routes: RuntimeRoute[] } | null> {
  const candidate = await readProductionRuntimeManifest(input.layout);
  if (!candidate) return null;
  if (candidate.releaseSha !== input.options.sha)
    throw new Error('activation-route-candidate-sha-differs');
  const selected = new Set(input.selectedProcesses);
  const manifests = new Map([[input.layout.releaseRoot, candidate]]);
  const routes: RuntimeRoute[] = [];
  const candidateCovered = new Set<string>();
  for (const [name, binding] of Object.entries(input.bindings)) {
    const requested = routesForProcess({
      project: input.options.project,
      manifest: candidate,
      name,
      binding,
    });
    for (const route of requested) candidateCovered.add(route.id);
    if (selected.has(name)) {
      routes.push(...requested);
      continue;
    }
    const retainedLayout = createReleaseLayout({ ...input.options, sha: binding.sha });
    if (retainedLayout.releaseRoot !== binding.releaseRoot)
      throw new Error(`activation-route-binding-root-differs: ${name}`);
    let manifest = manifests.get(binding.releaseRoot);
    if (!manifest) {
      const recorded = await readProductionRuntimeManifest(retainedLayout);
      if (!recorded)
        throw new Error(`activation-retained-route-manifest-unavailable: ${name}`);
      manifest = recorded;
      manifests.set(binding.releaseRoot, manifest);
    }
    if (canonicalJson(manifest.identity) !== canonicalJson(candidate.identity))
      throw new Error(`activation-retained-route-identity-differs: ${name}`);
    if (manifest.releaseSha !== binding.sha)
      throw new Error(`activation-retained-route-sha-differs: ${name}`);
    for (const route of routesForProcess({
      project: input.options.project,
      manifest,
      name,
      binding,
    })) {
      const { upstreamPortEnvironmentName, ...retained } = route;
      if (route.upstream === undefined) {
        routes.push(retained);
        continue;
      }
      const port = upstreamPortEnvironmentName
        ? binding.releaseEnvironment?.[upstreamPortEnvironmentName]
        : undefined;
      const upstream = new URL(route.upstream);
      if (port !== undefined) {
        if (!/^[0-9]+$/.test(port) || Number(port) < 1 || Number(port) > 65535)
          throw new Error(`activation-retained-route-port-invalid: ${name}`);
        upstream.port = port;
      }
      routes.push({ ...retained, upstream: upstream.toString() });
    }
  }
  for (const route of candidate.routes) {
    if (candidateCovered.has(route.id)) continue;
    const target = candidate.targets.find((one) => one.id === route.targetId);
    /* Files are bound to no process: the candidate's own route is the one that is served. */
    if (target?.kind === 'static') {
      routes.push(route);
      continue;
    }
    const name = target ? targetProcess(input.options.project, target) : undefined;
    if (name && input.options.plan?.disabledProcesses?.includes(name)) continue;
    throw new Error(`activation-route-target-unbound: ${route.id}`);
  }
  if (new Set(routes.map((route) => route.id)).size !== routes.length)
    throw new Error('activation-route-composition-duplicate-role');
  return { routes };
}
