import {
  componentGateId,
  managedApplicationGates,
  optionalComponentGates,
} from '../contract/managed-application-gates.ts';
import { ReleaseRefusal } from '../contract/release-refusal.ts';
import type { ApplicationRole } from '../managed-application/application-role.ts';
import type { ManagedApplicationPart } from '../managed-application/managed-application-parts.ts';
import type {
  ManagedApplicationUniversalGate,
  ManagedGateOverrides,
} from '../managed-application/managed-application-universal-gates.ts';
import type { AppTree } from './app-tree.ts';
import {
  type AppPackageManifest,
  readAppManifest,
  requireAppScript,
} from './app-workspace.ts';
import type { AppDeclaration } from './define-app.ts';

function sourceGateId(script: string): string {
  const sanitized = script
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, '-')
    .replace(/^-+|-+$/gu, '');
  return `source-${sanitized || 'gate'}`;
}

/**
 * The graph may order gates the app already owns, including selective gates. Only a new
 * id adds a universal command. The primary check and test still name the scripts the
 * runtime passport and adoption check read.
 */
export async function appGates(input: {
  app: AppDeclaration;
  root: AppPackageManifest;
  tree: AppTree;
  roles: readonly ApplicationRole[];
  parts: readonly ManagedApplicationPart[];
}) {
  const { app, root, tree } = input;
  const graph = app.gates?.graph ?? {};
  const gateWhy = 'the release gates every candidate with it';
  const rootScript = (kind: 'check' | 'test') =>
    requireAppScript(
      root,
      graph[componentGateId(app.id, kind)]?.script ?? kind,
      '.',
      gateWhy,
    );
  const scripts = {
    check: rootScript('check'),
    test: rootScript('test'),
    ...(app.gates?.lifecycle
      ? { lifecycle: requireAppScript(root, app.gates.lifecycle, '.', gateWhy) }
      : {}),
  };
  const sourceGateScripts = Array.isArray(app.gates?.source) ? app.gates.source : [];
  const universalGates: ManagedApplicationUniversalGate[] = sourceGateScripts.map(
    (script) => ({
      id: sourceGateId(script),
      script: requireAppScript(root, script, '.', gateWhy),
      phase: 'validate',
      dependsOn: [],
      execution: 'source',
    }),
  );
  const sourceIds = new Set(universalGates.map((gate) => gate.id));
  const derived = new Map<string, { script: string; dir: string }>();
  for (const gate of managedApplicationGates({ componentId: app.id, scripts }))
    derived.set(gate.id, { script: gate.script, dir: '.' });
  for (const component of [...input.roles, ...input.parts])
    for (const gate of optionalComponentGates(component.id, component.scripts))
      derived.set(gate.id, { script: gate.script, dir: component.packageRoot ?? '.' });

  const gateOverrides: ManagedGateOverrides = {};
  const ids = new Set([...Object.keys(graph), ...derived.keys(), ...sourceIds]);
  for (const [id, gate] of Object.entries(graph)) {
    if (sourceIds.has(id))
      throw new ReleaseRefusal(
        'app-gate-graph-id-taken',
        `gates.graph.${id} is already a gate of this declaration; name the graph gate otherwise`,
      );
    for (const dependency of gate.dependsOn)
      if (!ids.has(dependency))
        throw new ReleaseRefusal(
          'app-gate-graph-dependency-unknown',
          `gates.graph.${id} depends on ${dependency}, which the graph does not declare`,
        );
    const settings = {
      phase: gate.phase,
      dependsOn: [...gate.dependsOn],
      ...(gate.reads !== undefined ? { reads: [...gate.reads] } : {}),
      ...(gate.memoryMb !== undefined
        ? { resourceLimits: { memoryMb: gate.memoryMb } }
        : {}),
    };
    const existing = derived.get(id);
    if (existing) {
      if (
        (gate.dir !== undefined && gate.dir !== existing.dir) ||
        (gate.script !== undefined && gate.script !== existing.script)
      )
        throw new ReleaseRefusal(
          'app-gate-graph-id-taken',
          `gates.graph.${id} already runs ${existing.script} in ${existing.dir}`,
        );
      gateOverrides[id] = settings;
      continue;
    }
    if (gate.script === undefined)
      throw new ReleaseRefusal(
        'app-gate-graph-script-missing',
        `gates.graph.${id} does not name a derived gate and needs a script`,
      );
    const dir = gate.dir ?? '.';
    const manifest = dir === '.' ? root : await readAppManifest(tree, dir);
    universalGates.push({
      id,
      script: requireAppScript(
        manifest,
        gate.script,
        dir,
        `the release gates every candidate with gates.graph.${id}`,
      ),
      ...(dir !== '.' ? { packageRoot: dir } : {}),
      ...settings,
    });
  }
  return {
    scripts,
    ...(universalGates.length > 0 ? { universalGates } : {}),
    ...(Object.keys(gateOverrides).length > 0 ? { gateOverrides } : {}),
  };
}
