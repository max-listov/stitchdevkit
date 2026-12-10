/** The package scripts a managed application declares for its own gates. */
export interface ManagedApplicationGateScripts {
  check: string;
  test: string;
  lifecycle?: string | undefined;
}

/** One application gate: its component-command id and the package script it runs. */
export interface ManagedApplicationGate {
  id: string;
  script: string;
}

/** Kinds of derived gates a managed application, role, or part may declare. */
export type ComponentGateKind = 'check' | 'test' | 'lifecycle';

/** Canonical derived gate id for a managed application, role, or part component. */
export function componentGateId(componentId: string, kind: ComponentGateKind): string {
  return `${componentId}-${kind}`;
}

/** Every derived gate id a role component is permitted to declare. */
export function roleAllowedGateIds(roleId: string): [string, string] {
  return [componentGateId(roleId, 'check'), componentGateId(roleId, 'test')];
}

/** Derived `check`/`test` gates declared by a role or part component. */
export function optionalComponentGates(
  componentId: string,
  scripts?: { check?: string | undefined; test?: string | undefined } | undefined,
): ManagedApplicationGate[] {
  const gates: ManagedApplicationGate[] = [];
  if (scripts?.check)
    gates.push({ id: componentGateId(componentId, 'check'), script: scripts.check });
  if (scripts?.test)
    gates.push({ id: componentGateId(componentId, 'test'), script: scripts.test });
  return gates;
}

/**
 * The gates the application itself declares — `check`, `test` and, when declared, `lifecycle` —
 * named `<componentId>-<kind>` and sorted by id.
 *
 * This is the one statement of which application gates exist, and every reader takes it from here:
 * the release builds their commands, the project validation requires them, the declaration schema
 * reserves their ids and the adoption check finds their scripts. Every component model runs each
 * of them. A single application component runs them as its own gates; per-role components replace
 * the application's build with one build per role, but not its gates, which then run once per
 * release as universal gates beside each role's own.
 */
export function managedApplicationGates(input: {
  componentId: string;
  scripts: ManagedApplicationGateScripts;
}): ManagedApplicationGate[] {
  return [
    { id: componentGateId(input.componentId, 'check'), script: input.scripts.check },
    ...(input.scripts.lifecycle !== undefined
      ? [
          {
            id: componentGateId(input.componentId, 'lifecycle'),
            script: input.scripts.lifecycle,
          },
        ]
      : []),
    { id: componentGateId(input.componentId, 'test'), script: input.scripts.test },
  ];
}
