import { canonicalJson } from '../../../src/canonical-serialization.ts';
import type {
  ReleasePlanCheckResult,
  ReleasePlanCommandExpectation,
  ReleasePlanComponentExpectation,
  ReleasePlanExpectation,
  ReleasePlanProbeExpectation,
  ReleasePlanRoleExpectation,
  ReleasePlanRouteExpectation,
  ReleasePlanViolation,
} from './project-explain-assert-contract.ts';
import {
  parseReleaseExplain,
  type ReleaseExplainReader,
} from './project-explain-schema.ts';

function sameValue(left: unknown, right: unknown): boolean {
  if (left === undefined && right === undefined) return true;
  if (left === undefined || right === undefined) return false;
  return canonicalJson(left) === canonicalJson(right);
}

function pushMismatch(
  violations: ReleasePlanViolation[],
  fieldPath: string,
  expected: unknown,
  actual: unknown,
): void {
  violations.push({
    path: fieldPath,
    expected,
    actual,
    message: `${fieldPath}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
  });
}

function checkEqual(
  violations: ReleasePlanViolation[],
  fieldPath: string,
  expected: unknown,
  actual: unknown,
): void {
  if (expected !== undefined && !sameValue(expected, actual)) {
    pushMismatch(violations, fieldPath, expected, actual);
  }
}

function checkIncludesAll(
  violations: ReleasePlanViolation[],
  fieldPath: string,
  expected: readonly string[] | undefined,
  actual: readonly string[],
): void {
  if (expected === undefined) return;
  const present = new Set(actual);
  const missing = expected.filter((entry) => !present.has(entry));
  if (missing.length > 0) {
    violations.push({
      path: fieldPath,
      expected,
      actual,
      message: `${fieldPath}: missing ${missing.join(', ')} (actual: ${JSON.stringify(actual)})`,
    });
  }
}

function checkExtraKeys(
  violations: ReleasePlanViolation[],
  fieldPath: string,
  expectedIds: readonly string[],
  actualIds: readonly string[],
): void {
  const allowed = new Set(expectedIds);
  const extras = actualIds.filter((id) => !allowed.has(id)).sort();
  if (extras.length > 0) {
    violations.push({
      path: fieldPath,
      expected: [...expectedIds].sort(),
      actual: [...actualIds].sort(),
      message: `${fieldPath}: unexpected extra item(s): ${extras.join(', ')}`,
    });
  }
}

function normalizeEntries<Spec extends object>(
  expected: Readonly<Record<string, Spec>> | readonly string[],
): ReadonlyArray<readonly [string, Spec | undefined]> {
  return Array.isArray(expected)
    ? expected.map((id): readonly [string, undefined] => [id, undefined])
    : Object.entries(expected);
}

function checkExpectedMap<Item, Spec extends object>(input: {
  violations: ReleasePlanViolation[];
  prefix: string;
  expected: Readonly<Record<string, Spec>> | readonly string[] | undefined;
  exact?: boolean | undefined;
  actualById: ReadonlyMap<string, Item>;
  checkItem: (id: string, spec: Spec, actual: Item) => void;
}): void {
  if (input.expected === undefined) return;
  const entries = normalizeEntries(input.expected);
  for (const [id, spec] of entries) {
    const actual = input.actualById.get(id);
    if (actual === undefined) {
      pushMismatch(input.violations, `${input.prefix}.${id}`, 'present', 'missing');
      continue;
    }
    if (spec !== undefined) input.checkItem(id, spec, actual);
  }
  if (input.exact) {
    checkExtraKeys(
      input.violations,
      input.prefix,
      entries.map(([id]) => id),
      [...input.actualById.keys()],
    );
  }
}

interface CommandShape {
  executable: string;
  args: string[];
  cwd?: string | undefined;
  phase?: string | undefined;
  execution?: string | undefined;
}

function checkCommand(
  violations: ReleasePlanViolation[],
  fieldPath: string,
  expected: ReleasePlanCommandExpectation,
  actual: CommandShape | undefined,
): void {
  if (actual === undefined) {
    pushMismatch(violations, fieldPath, expected, undefined);
    return;
  }
  checkEqual(
    violations,
    `${fieldPath}.executable`,
    expected.executable,
    actual.executable,
  );
  checkEqual(violations, `${fieldPath}.args`, expected.args, actual.args);
  checkEqual(violations, `${fieldPath}.cwd`, expected.cwd, actual.cwd);
  checkEqual(violations, `${fieldPath}.phase`, expected.phase, actual.phase);
  checkEqual(violations, `${fieldPath}.execution`, expected.execution, actual.execution);
}

function checkRoles(
  violations: ReleasePlanViolation[],
  explain: ReleaseExplainReader,
  expectation: ReleasePlanExpectation,
): void {
  checkExpectedMap<ReleaseExplainReader['roles'][number], ReleasePlanRoleExpectation>({
    violations,
    prefix: 'roles',
    expected: expectation.roles,
    exact: expectation.exactRoles,
    actualById: new Map(explain.roles.map((role) => [role.id, role])),
    checkItem: (id, spec, role) => {
      checkEqual(violations, `roles.${id}.kind`, spec.kind, role.kind);
      checkEqual(violations, `roles.${id}.process`, spec.process, role.process);
      checkEqual(violations, `roles.${id}.unit`, spec.unit, role.unit);
      checkEqual(violations, `roles.${id}.executable`, spec.executable, role.executable);
      checkEqual(violations, `roles.${id}.cwd`, spec.cwd, role.cwd);
      checkEqual(violations, `roles.${id}.launcher`, spec.launcher, role.launcher);
      checkEqual(
        violations,
        `roles.${id}.launcherArgs`,
        spec.launcherArgs,
        role.launcherArgs,
      );
      checkEqual(violations, `roles.${id}.args`, spec.args, role.args);
      checkEqual(violations, `roles.${id}.portEnv`, spec.portEnv, role.portEnv);
      checkEqual(
        violations,
        `roles.${id}.singleInstance`,
        spec.singleInstance,
        role.singleInstance,
      );
      checkEqual(
        violations,
        `roles.${id}.exclusiveResource`,
        spec.exclusiveResource,
        role.exclusiveResource,
      );
      checkIncludesAll(
        violations,
        `roles.${id}.dependsOn`,
        spec.dependsOn,
        role.dependsOn,
      );
      checkIncludesAll(violations, `roles.${id}.probes`, spec.probes, role.probes);
    },
  });
}

function checkComponents(
  violations: ReleasePlanViolation[],
  explain: ReleaseExplainReader,
  expectation: ReleasePlanExpectation,
): void {
  checkExpectedMap<
    ReleaseExplainReader['components'][number],
    ReleasePlanComponentExpectation
  >({
    violations,
    prefix: 'components',
    expected: expectation.components,
    exact: expectation.exactComponents,
    actualById: new Map(explain.components.map((component) => [component.id, component])),
    checkItem: (id, spec, component) => {
      checkIncludesAll(
        violations,
        `components.${id}.inputs`,
        spec.inputsInclude,
        component.inputs,
      );
      checkIncludesAll(
        violations,
        `components.${id}.outputs`,
        spec.outputs,
        component.outputs,
      );
      checkIncludesAll(
        violations,
        `components.${id}.dependencies`,
        spec.dependencies,
        component.dependencies,
      );
      checkIncludesAll(violations, `components.${id}.gates`, spec.gates, component.gates);
      checkIncludesAll(
        violations,
        `components.${id}.builds`,
        spec.builds,
        component.builds,
      );
      checkIncludesAll(
        violations,
        `components.${id}.probes`,
        spec.probes,
        component.probes,
      );
    },
  });
  checkIncludesAll(
    violations,
    'universalGates',
    expectation.universalGates,
    explain.universalGates,
  );
  checkIncludesAll(
    violations,
    'universalProbes',
    expectation.universalProbes,
    explain.universalProbes,
  );
}

function checkProbesAndRoutes(
  violations: ReleasePlanViolation[],
  explain: ReleaseExplainReader,
  expectation: ReleasePlanExpectation,
): void {
  checkExpectedMap<ReleaseExplainReader['probes'][number], ReleasePlanProbeExpectation>({
    violations,
    prefix: 'probes',
    expected: expectation.probes,
    exact: expectation.exactProbes,
    actualById: new Map(explain.probes.map((probe) => [probe.id, probe])),
    checkItem: (id, spec, probe) => {
      checkEqual(violations, `probes.${id}.phase`, spec.phase, probe.phase);
      checkEqual(violations, `probes.${id}.process`, spec.process, probe.process);
    },
  });
  checkExpectedMap<ReleaseExplainReader['routes'][number], ReleasePlanRouteExpectation>({
    violations,
    prefix: 'routes',
    expected: expectation.routes,
    exact: expectation.exactRoutes,
    actualById: new Map(explain.routes.map((route) => [route.id, route])),
    checkItem: (id, spec, route) => {
      checkEqual(violations, `routes.${id}.targetId`, spec.targetId, route.targetId);
      checkEqual(
        violations,
        `routes.${id}.pathPrefix`,
        spec.pathPrefix,
        route.pathPrefix,
      );
      checkEqual(violations, `routes.${id}.exposure`, spec.exposure, route.exposure);
      if (spec.loggingOwner !== undefined) {
        checkEqual(
          violations,
          `routes.${id}.logging.owner`,
          spec.loggingOwner,
          route.logging?.owner,
        );
      }
    },
  });
}

function checkTrafficSwitching(
  violations: ReleasePlanViolation[],
  explain: ReleaseExplainReader,
  expected: ReleasePlanExpectation['trafficSwitching'],
): void {
  if (expected === undefined) return;
  const actual = explain.trafficSwitching;
  if (expected === null) {
    if (actual !== undefined) pushMismatch(violations, 'trafficSwitching', null, actual);
    return;
  }
  if (actual === undefined) {
    pushMismatch(violations, 'trafficSwitching', expected, undefined);
    return;
  }
  checkEqual(violations, 'trafficSwitching.strategy', expected.strategy, actual.strategy);
  checkEqual(violations, 'trafficSwitching.release', expected.release, actual.release);
  if (expected.refusalCode !== undefined) {
    checkEqual(
      violations,
      'trafficSwitching.refusal.code',
      expected.refusalCode,
      actual.refusal?.code ?? null,
    );
  }
  checkIncludesAll(
    violations,
    'trafficSwitching.routes',
    expected.routes,
    actual.routes.map((route) => route.route),
  );
  if (expected.roleModes !== undefined) {
    const modeByProcess = new Map(actual.roles.map((role) => [role.process, role.mode]));
    for (const [processName, mode] of Object.entries(expected.roleModes)) {
      checkEqual(
        violations,
        `trafficSwitching.roles.${processName}.mode`,
        mode,
        modeByProcess.get(processName),
      );
    }
  }
}

/**
 * Evaluate semantic expectations against a `release-explain/v1` document (object or JSON string).
 *
 * Returns structured violations instead of throwing so callers can inspect or format findings.
 */
export function inspectReleasePlan(
  plan: unknown,
  expectation: ReleasePlanExpectation,
): ReleasePlanCheckResult {
  const explain = parseReleaseExplain(plan);
  const violations: ReleasePlanViolation[] = [];

  checkEqual(violations, 'id', expectation.id, explain.id);
  checkEqual(violations, 'branch', expectation.branch, explain.branch);
  checkEqual(violations, 'environment', expectation.environment, explain.environment);
  checkEqual(violations, 'deploymentId', expectation.deploymentId, explain.deploymentId);
  checkEqual(violations, 'buildMode', expectation.buildMode, explain.buildMode);
  checkEqual(violations, 'buildSite', expectation.buildSite, explain.buildSite);

  checkRoles(violations, explain, expectation);
  checkComponents(violations, explain, expectation);

  if (expectation.commands !== undefined) {
    const keys: ReadonlyArray<
      'gates' | 'install' | 'sourceInstall' | 'generate' | 'build' | 'preflight'
    > = ['gates', 'install', 'sourceInstall', 'generate', 'build', 'preflight'];
    for (const name of keys) {
      const spec = expectation.commands[name];
      if (spec !== undefined) {
        checkCommand(violations, `commands.${name}`, spec, explain.commands[name]);
      }
    }
  }
  checkExpectedMap<CommandShape, ReleasePlanCommandExpectation>({
    violations,
    prefix: 'componentCommands.gates',
    expected: expectation.gates,
    exact: expectation.exactGates,
    actualById: new Map(Object.entries(explain.componentCommands?.gates ?? {})),
    checkItem: (id, spec, command) =>
      checkCommand(violations, `componentCommands.gates.${id}`, spec, command),
  });
  checkExpectedMap<CommandShape, ReleasePlanCommandExpectation>({
    violations,
    prefix: 'componentCommands.builds',
    expected: expectation.builds,
    exact: expectation.exactBuilds,
    actualById: new Map(Object.entries(explain.componentCommands?.builds ?? {})),
    checkItem: (id, spec, command) =>
      checkCommand(violations, `componentCommands.builds.${id}`, spec, command),
  });
  checkProbesAndRoutes(violations, explain, expectation);

  if (expectation.environmentNames !== undefined) {
    const actualEnv = explain.environmentNames ?? {
      required: [],
      ports: [],
      database: [],
    };
    checkIncludesAll(
      violations,
      'environmentNames.required',
      expectation.environmentNames.required,
      actualEnv.required,
    );
    checkIncludesAll(
      violations,
      'environmentNames.ports',
      expectation.environmentNames.ports,
      actualEnv.ports,
    );
    checkIncludesAll(
      violations,
      'environmentNames.database',
      expectation.environmentNames.database,
      actualEnv.database,
    );
  }
  if (expectation.migrations !== undefined) {
    if (expectation.migrations === null) {
      if (explain.migrations !== undefined) {
        pushMismatch(violations, 'migrations', null, explain.migrations);
      }
    } else if (explain.migrations === undefined) {
      pushMismatch(violations, 'migrations', expectation.migrations, undefined);
    } else {
      checkEqual(
        violations,
        'migrations.engine',
        expectation.migrations.engine,
        explain.migrations.engine,
      );
      checkEqual(
        violations,
        'migrations.root',
        expectation.migrations.root,
        explain.migrations.root,
      );
      checkEqual(
        violations,
        'migrations.lockFile',
        expectation.migrations.lockFile,
        explain.migrations.lockFile,
      );
      if (expectation.migrations.squashedMigrations !== undefined) {
        checkEqual(
          violations,
          'migrations.squashedMigrations',
          [...expectation.migrations.squashedMigrations].sort(),
          [...(explain.migrations.squashedMigrations ?? [])].sort(),
        );
      }
    }
  }
  checkTrafficSwitching(violations, explain, expectation.trafficSwitching);

  return { ok: violations.length === 0, explain, violations };
}

/**
 * Assert semantic properties of a `release-explain/v1` plan without brittle full-JSON snapshots.
 *
 * Throws an `Error` listing every unmet semantic expectation when the plan diverges; returns the
 * parsed `ReleaseExplainReader` when all expectations hold.
 */
export function assertReleasePlan(
  plan: unknown,
  expectation: ReleasePlanExpectation,
): ReleaseExplainReader {
  const result = inspectReleasePlan(plan, expectation);
  if (!result.ok) {
    const details = result.violations.map((entry) => `  - ${entry.message}`).join('\n');
    throw new Error(
      `Release plan assertion failed for ${result.explain.id} (${result.violations.length} violation(s)):\n${details}`,
    );
  }
  return result.explain;
}
