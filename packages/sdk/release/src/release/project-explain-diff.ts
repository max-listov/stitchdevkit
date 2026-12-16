import { canonicalJson } from '../../../src/canonical-serialization.ts';
import {
  RELEASE_EXPLAIN_DIFF_SCHEMA,
  type ReleaseExplainDiff,
  type ReleaseExplainDiffChange,
  ReleaseExplainDiffSchema,
  type ReleaseExplainDiffSection,
} from './project-explain-diff-schema.ts';
import {
  parseReleaseExplain,
  type ReleaseExplainReader,
} from './project-explain-schema.ts';

function isEqualValue(left: unknown, right: unknown): boolean {
  if (left === undefined && right === undefined) return true;
  if (left === undefined || right === undefined) return false;
  return canonicalJson(left) === canonicalJson(right);
}

function readField(record: unknown, key: string): unknown {
  if (typeof record !== 'object' || record === null) return undefined;
  return Reflect.get(record, key);
}

function diffSelectedFields(input: {
  changes: ReleaseExplainDiffChange[];
  section: ReleaseExplainDiffSection;
  target: string;
  prefix: string;
  fields: readonly string[];
  before: unknown;
  after: unknown;
}): void {
  for (const field of input.fields) {
    const prev = readField(input.before, field);
    const next = readField(input.after, field);
    if (isEqualValue(prev, next)) continue;
    const fieldPath = `${input.prefix}.${field}`;
    if (prev === undefined) {
      input.changes.push({
        section: input.section,
        kind: 'added',
        target: input.target,
        path: fieldPath,
        after: next,
      });
    } else if (next === undefined) {
      input.changes.push({
        section: input.section,
        kind: 'removed',
        target: input.target,
        path: fieldPath,
        before: prev,
      });
    } else {
      input.changes.push({
        section: input.section,
        kind: 'changed',
        target: input.target,
        path: fieldPath,
        before: prev,
        after: next,
      });
    }
  }
}

function diffKeyedRecords(input: {
  changes: ReleaseExplainDiffChange[];
  section: ReleaseExplainDiffSection;
  prefix: string;
  fields: readonly string[];
  before: ReadonlyMap<string, unknown>;
  after: ReadonlyMap<string, unknown>;
}): void {
  const keys = [...new Set([...input.before.keys(), ...input.after.keys()])].sort();
  for (const key of keys) {
    const prev = input.before.get(key);
    const next = input.after.get(key);
    const itemPath = `${input.prefix}.${key}`;
    if (prev === undefined) {
      input.changes.push({
        section: input.section,
        kind: 'added',
        target: key,
        path: itemPath,
        after: next,
      });
      continue;
    }
    if (next === undefined) {
      input.changes.push({
        section: input.section,
        kind: 'removed',
        target: key,
        path: itemPath,
        before: prev,
      });
      continue;
    }
    diffSelectedFields({
      changes: input.changes,
      section: input.section,
      target: key,
      prefix: itemPath,
      fields: input.fields,
      before: prev,
      after: next,
    });
  }
}

function indexByKey<T>(
  items: readonly T[],
  keyOf: (item: T) => string,
): Map<string, unknown> {
  return new Map(items.map((item) => [keyOf(item), item]));
}

function recordToMap(
  record: Readonly<Record<string, unknown>> | undefined,
): Map<string, unknown> {
  return new Map(Object.entries(record ?? {}));
}

const ROLE_FIELDS: readonly string[] = [
  'kind',
  'process',
  'unit',
  'executable',
  'cwd',
  'launcher',
  'launcherArgs',
  'args',
  'portEnv',
  'singleInstance',
  'exclusiveResource',
  'dependsOn',
  'probes',
  'stopTimeoutMs',
  'outputs',
];

const COMPONENT_FIELDS: readonly string[] = [
  'inputs',
  'outputs',
  'dependencies',
  'gates',
  'builds',
  'probes',
];

const COMMAND_FIELDS: readonly string[] = [
  'executable',
  'args',
  'cwd',
  'buildResourceLimits',
];

const GATE_FIELDS: readonly string[] = [
  'executable',
  'args',
  'cwd',
  'phase',
  'dependsOn',
  'execution',
  'reads',
  'deferrable',
  'retiredHandoff',
  'buildResourceLimits',
];

const BUILD_FIELDS: readonly string[] = [
  'executable',
  'args',
  'cwd',
  'dependsOn',
  'buildResourceLimits',
];

const PROCESS_FIELDS: readonly string[] = [
  'executable',
  'cwd',
  'interpreter',
  'args',
  'portEnv',
  'outputs',
  'runtimeStatePaths',
  'previousBuildAssets',
  'stateRootEnv',
  'statePathsEnv',
  'stopTimeoutMs',
  'singleInstance',
  'exclusiveResource',
  'dependsOn',
  'environment',
  'logs',
  'osIdentity',
  'wireServices',
];

const PROBE_FIELDS: readonly string[] = ['phase', 'process', 'dependsOn', 'verify'];
const ROUTE_FIELDS: readonly string[] = [
  'targetId',
  'pathPrefix',
  'exposure',
  'tls',
  'logging',
];

function diffTrafficSwitching(
  changes: ReleaseExplainDiffChange[],
  before: ReleaseExplainReader['trafficSwitching'],
  after: ReleaseExplainReader['trafficSwitching'],
): void {
  if (before === undefined && after === undefined) return;
  if (before === undefined) {
    changes.push({
      section: 'trafficSwitching',
      kind: 'added',
      target: 'trafficSwitching',
      path: 'trafficSwitching',
      after,
    });
    return;
  }
  if (after === undefined) {
    changes.push({
      section: 'trafficSwitching',
      kind: 'removed',
      target: 'trafficSwitching',
      path: 'trafficSwitching',
      before,
    });
    return;
  }
  diffSelectedFields({
    changes,
    section: 'trafficSwitching',
    target: 'trafficSwitching',
    prefix: 'trafficSwitching',
    fields: ['strategy', 'release', 'refusal', 'node'],
    before,
    after,
  });
  diffKeyedRecords({
    changes,
    section: 'trafficSwitching',
    prefix: 'trafficSwitching.routes',
    fields: ['process', 'service', 'throughSwitch'],
    before: indexByKey(before.routes, (route) => route.route),
    after: indexByKey(after.routes, (route) => route.route),
  });
  diffKeyedRecords({
    changes,
    section: 'trafficSwitching',
    prefix: 'trafficSwitching.roles',
    fields: ['singleInstance', 'mode', 'maxPauseMs'],
    before: indexByKey(before.roles, (role) => role.process),
    after: indexByKey(after.roles, (role) => role.process),
  });
}

function diffNodeFacts(
  changes: ReleaseExplainDiffChange[],
  before: ReleaseExplainReader['nodeFacts'],
  after: ReleaseExplainReader['nodeFacts'],
): void {
  const beforeAsked = 'node' in before;
  const afterAsked = 'node' in after;
  if (beforeAsked !== afterAsked) {
    changes.push({
      section: 'nodeFacts',
      kind: 'changed',
      target: 'nodeFacts',
      path: 'nodeFacts',
      before,
      after,
    });
    return;
  }
  const fields = beforeAsked
    ? ['node', 'deploymentRoot', 'appsRoot', 'portRange', 'facts']
    : ['resolvedOn', 'fields', 'ask'];
  diffSelectedFields({
    changes,
    section: 'nodeFacts',
    target: 'nodeFacts',
    prefix: 'nodeFacts',
    fields,
    before,
    after,
  });
}

/**
 * Compare two `release-explain/v1` documents and report every structural difference by section.
 *
 * Ignores host-only `executionCapability` and unknown additive passthrough fields so DevKit
 * patch releases that add metadata produce zero false-positive plan diffs.
 */
export function diffReleaseExplain(
  beforeInput: unknown,
  afterInput: unknown,
): ReleaseExplainDiff {
  const before = parseReleaseExplain(beforeInput);
  const after = parseReleaseExplain(afterInput);
  const changes: ReleaseExplainDiffChange[] = [];

  diffSelectedFields({
    changes,
    section: 'identity',
    target: after.id,
    prefix: 'identity',
    fields: ['id', 'branch', 'environment', 'deploymentId', 'buildMode', 'buildSite'],
    before,
    after,
  });
  diffKeyedRecords({
    changes,
    section: 'roles',
    prefix: 'roles',
    fields: ROLE_FIELDS,
    before: indexByKey(before.roles, (role) => role.id),
    after: indexByKey(after.roles, (role) => role.id),
  });
  diffKeyedRecords({
    changes,
    section: 'components',
    prefix: 'components',
    fields: COMPONENT_FIELDS,
    before: indexByKey(before.components, (component) => component.id),
    after: indexByKey(after.components, (component) => component.id),
  });
  diffSelectedFields({
    changes,
    section: 'components',
    target: 'universal',
    prefix: 'components',
    fields: ['universalGates', 'universalProbes'],
    before,
    after,
  });
  diffKeyedRecords({
    changes,
    section: 'commands',
    prefix: 'commands',
    fields: COMMAND_FIELDS,
    before: recordToMap(before.commands),
    after: recordToMap(after.commands),
  });
  diffKeyedRecords({
    changes,
    section: 'gates',
    prefix: 'componentCommands.gates',
    fields: GATE_FIELDS,
    before: recordToMap(before.componentCommands?.gates),
    after: recordToMap(after.componentCommands?.gates),
  });
  diffKeyedRecords({
    changes,
    section: 'builds',
    prefix: 'componentCommands.builds',
    fields: BUILD_FIELDS,
    before: recordToMap(before.componentCommands?.builds),
    after: recordToMap(after.componentCommands?.builds),
  });
  diffKeyedRecords({
    changes,
    section: 'processes',
    prefix: 'processes',
    fields: PROCESS_FIELDS,
    before: indexByKey(before.processes, (proc) => proc.name),
    after: indexByKey(after.processes, (proc) => proc.name),
  });
  diffKeyedRecords({
    changes,
    section: 'probes',
    prefix: 'probes',
    fields: PROBE_FIELDS,
    before: indexByKey(before.probes, (probe) => probe.id),
    after: indexByKey(after.probes, (probe) => probe.id),
  });
  diffKeyedRecords({
    changes,
    section: 'routes',
    prefix: 'routes',
    fields: ROUTE_FIELDS,
    before: indexByKey(before.routes, (route) => route.id),
    after: indexByKey(after.routes, (route) => route.id),
  });
  diffSelectedFields({
    changes,
    section: 'environment',
    target: 'environmentNames',
    prefix: 'environmentNames',
    fields: ['required', 'ports', 'database'],
    before: before.environmentNames ?? {},
    after: after.environmentNames ?? {},
  });
  if (before.migrations !== undefined || after.migrations !== undefined) {
    diffSelectedFields({
      changes,
      section: 'migrations',
      target: 'migrations',
      prefix: 'migrations',
      fields: ['engine', 'root', 'lockFile', 'squashedMigrations'],
      before: before.migrations ?? {},
      after: after.migrations ?? {},
    });
  }
  diffTrafficSwitching(changes, before.trafficSwitching, after.trafficSwitching);
  diffNodeFacts(changes, before.nodeFacts, after.nodeFacts);

  let added = 0;
  let removed = 0;
  let changed = 0;
  for (const entry of changes) {
    if (entry.kind === 'added') added += 1;
    else if (entry.kind === 'removed') removed += 1;
    else changed += 1;
  }

  return ReleaseExplainDiffSchema.parse({
    schema: RELEASE_EXPLAIN_DIFF_SCHEMA,
    status: changes.length === 0 ? 'unchanged' : 'changed',
    before: { id: before.id, environment: before.environment, branch: before.branch },
    after: { id: after.id, environment: after.environment, branch: after.branch },
    summary: { added, removed, changed, total: changes.length },
    changes,
  });
}

function previewValue(value: unknown): string {
  const rendered = JSON.stringify(value);
  return rendered.length <= 120 ? rendered : `${rendered.slice(0, 117)}...`;
}

/** Render a `ReleaseExplainDiff` as concise, human-readable text grouped by section. */
export function formatReleaseExplainDiff(diff: ReleaseExplainDiff): string {
  const label = diff.after.environment
    ? `${diff.after.id} (${diff.after.environment})`
    : diff.after.id;
  if (diff.status === 'unchanged') {
    return `Release plan unchanged: ${label}`;
  }
  const lines: string[] = [
    `Release plan changed: ${label} (+${diff.summary.added} added, -${diff.summary.removed} removed, ~${diff.summary.changed} changed)`,
  ];
  const sections = [...new Set(diff.changes.map((entry) => entry.section))];
  for (const section of sections) {
    lines.push(`  [${section}]`);
    for (const entry of diff.changes.filter((item) => item.section === section)) {
      if (entry.kind === 'added') {
        lines.push(`    + ${entry.path}: ${previewValue(entry.after)}`);
      } else if (entry.kind === 'removed') {
        lines.push(`    - ${entry.path}: ${previewValue(entry.before)}`);
      } else {
        lines.push(
          `    ~ ${entry.path}: ${previewValue(entry.before)} -> ${previewValue(entry.after)}`,
        );
      }
    }
  }
  return lines.join('\n');
}
