import type { ReleaseProbe } from '../contract/adapters.ts';
import { releaseProbeDependencyClosure } from '../release/probe-selection.ts';
import type { ResolvedApplicationRole } from './application-role.ts';
import type { ManagedApplicationPart } from './managed-application-parts.ts';

export interface ResolvedManagedApplicationGraphProbes {
  universalProbes: string[];
  roleComponentProbes: Record<string, string[]>;
  partComponentProbes: Record<string, string[]>;
  singleComponentProbes: string[];
}

/**
 * Resolve how declared and derived probes attach to `componentGraph.universalProbes`
 * and per-component `probes`.
 *
 * When neither `universalProbes` nor any `componentProbes` is declared, every probe stays
 * universal (the safe default). When `universalProbes` is declared, every role component
 * carries its bound role probes plus any `componentProbes`, every part carries its
 * `componentProbes`, and every declared probe must be reachable from `universalProbes` or
 * at least one component's `probes` (including transitive `dependsOn` prerequisites).
 */
export function resolveManagedApplicationGraphProbes(input: {
  probes: readonly ReleaseProbe[];
  roles: readonly ResolvedApplicationRole[];
  parts: readonly ManagedApplicationPart[];
  declaredProbes: readonly ReleaseProbe[];
  perRole: boolean;
  declaredUniversalProbes?: readonly string[] | undefined;
  roleProbeIds: (
    role: ResolvedApplicationRole,
    probeIds: ReadonlySet<string>,
    declaredProbes: readonly ReleaseProbe[],
  ) => string[];
}): ResolvedManagedApplicationGraphProbes {
  const probeIds = new Set(input.probes.map((probe) => probe.id));
  const hasAnyComponentProbes =
    input.roles.some((role) => (role.componentProbes?.length ?? 0) > 0) ||
    input.parts.some((part) => (part.componentProbes?.length ?? 0) > 0);

  if (input.declaredUniversalProbes === undefined) {
    if (hasAnyComponentProbes) {
      throw new Error(
        'componentProbes requires declaring application.universalProbes so selective probe ownership is explicit',
      );
    }
    return {
      universalProbes: [...probeIds].sort(),
      roleComponentProbes: {},
      partComponentProbes: {},
      singleComponentProbes: [],
    };
  }

  for (const id of input.declaredUniversalProbes) {
    if (!probeIds.has(id)) {
      throw new Error(`universalProbes references unknown probe: ${id}`);
    }
  }
  const universalProbes = [...new Set(input.declaredUniversalProbes)].sort();
  const universalSet = new Set(universalProbes);

  const partComponentProbes: Record<string, string[]> = {};
  const allPartProbeIds = new Set<string>();
  for (const part of input.parts) {
    const ids: string[] = [];
    for (const id of part.componentProbes ?? []) {
      if (!probeIds.has(id)) {
        throw new Error(
          `managed application part ${part.id} componentProbes references unknown probe: ${id}`,
        );
      }
      if (!universalSet.has(id)) {
        ids.push(id);
        allPartProbeIds.add(id);
      }
    }
    partComponentProbes[part.id] = [...new Set(ids)].sort();
  }

  const roleComponentProbes: Record<string, string[]> = {};
  let singleComponentProbes: string[] = [];

  if (input.perRole) {
    for (const role of input.roles) {
      for (const id of role.componentProbes ?? []) {
        if (!probeIds.has(id)) {
          throw new Error(
            `role ${role.id} componentProbes references unknown probe: ${id}`,
          );
        }
      }
      const bound = [
        ...input.roleProbeIds(role, probeIds, input.declaredProbes),
        ...(role.componentProbes ?? []),
      ].filter((id) => !universalSet.has(id));
      roleComponentProbes[role.id] = [...new Set(bound)].sort();
    }
  } else {
    singleComponentProbes = [...probeIds]
      .filter((id) => !universalSet.has(id) && !allPartProbeIds.has(id))
      .sort();
  }

  const assignedRoots = [
    ...universalProbes,
    ...Object.values(roleComponentProbes).flat(),
    ...Object.values(partComponentProbes).flat(),
    ...singleComponentProbes,
  ];
  const reachable = new Set(releaseProbeDependencyClosure(assignedRoots, input.probes));
  const orphaned = [...probeIds].filter((id) => !reachable.has(id)).sort();
  if (orphaned.length > 0) {
    throw new Error(
      `declared probes are not assigned to universalProbes or any component: ${orphaned.join(', ')}`,
    );
  }

  return {
    universalProbes,
    roleComponentProbes,
    partComponentProbes,
    singleComponentProbes,
  };
}
