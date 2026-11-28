import { expect, test } from 'bun:test';
import {
  ComponentGraphSchema,
  planComponentRelease,
} from '../src/plan/component-plan.ts';

function graph() {
  return ComponentGraphSchema.parse({
    schemaVersion: 2,
    universalProbes: ['health'],
    databaseInputs: ['store/migrations/**'],
    components: [
      { id: 'store', inputs: ['store/**'] },
      { id: 'types', inputs: ['types/**'], dependencies: ['store'] },
      {
        id: 'api',
        inputs: ['api/**'],
        dependencies: ['types'],
        processes: ['api'],
        outputs: ['api/dist'],
      },
      { id: 'ui', inputs: ['ui/**'], processes: ['ui'], outputs: ['ui/dist'] },
    ],
  });
}

const migration = 'store/migrations/next/migration.sql';

test('auto migration follows a transitive check-only schema dependency', () => {
  const plan = planComponentRelease({
    graph: graph(),
    gateDefinitions: {},
    changedPaths: [migration],
  });
  expect(plan.selection?.published).toEqual(['api']);
  expect(plan.selection?.checks).toEqual(['api', 'store', 'types']);
  expect(plan.databaseImpact).toBeTrue();
  expect(plan.selection?.liveMutations.database).toBeTrue();
});

test('multiple publishing consumers of one schema require migration once', () => {
  const shared = graph();
  shared.components.find((one) => one.id === 'ui')?.dependencies.push('store');
  const plan = planComponentRelease({
    graph: shared,
    gateDefinitions: {},
    changedPaths: [migration],
  });
  expect(plan.selection?.published).toEqual(['api', 'ui']);
  expect(plan.databaseImpact).toBeTrue();
});

test('explicit schema consumer has authority while an unrelated UI stays retained', () => {
  const plan = planComponentRelease({
    graph: graph(),
    gateDefinitions: {},
    changedPaths: [migration],
    requestedComponents: ['api'],
  });
  expect(plan.selection?.retained).toEqual(['ui']);
  expect(plan.databaseImpact).toBeTrue();
});

test('checking affected retained applications does not grant the selected UI migration authority', () => {
  const plan = planComponentRelease({
    graph: graph(),
    gateDefinitions: {},
    changedPaths: [migration, 'ui/page.ts'],
    requestedComponents: ['ui'],
  });
  expect(plan.selection?.checks).toContain('store');
  expect(plan.selection?.checks).toContain('api');
  expect(plan.selection?.published).toEqual(['ui']);
  expect(plan.databaseImpact).toBeFalse();
});

test('ordinary shared type changes do not imply a database mutation', () => {
  const plan = planComponentRelease({
    graph: graph(),
    gateDefinitions: {},
    changedPaths: ['store/client-types.ts'],
  });
  expect(plan.selection?.published).toEqual(['api']);
  expect(plan.databaseImpact).toBeFalse();
});

test('an unconsumed check-only migration input does not mutate the product database', () => {
  const isolated = graph();
  isolated.components.find((one) => one.id === 'types')?.dependencies.splice(0);
  const plan = planComponentRelease({
    graph: isolated,
    gateDefinitions: {},
    changedPaths: [migration],
  });
  expect(plan.selection?.published).toEqual([]);
  expect(plan.databaseImpact).toBeFalse();
});

test('an empty qualified selected baseline does not fall back to retained runtime changes', () => {
  const plan = planComponentRelease({
    graph: graph(),
    gateDefinitions: {},
    changedPaths: [migration],
    requestedComponents: ['api'],
    componentRuntimePaths: { api: [], ui: [migration] },
  });
  expect(plan.selection?.checks).toContain('store');
  expect(plan.databaseImpact).toBeFalse();
});

test('a qualified publishing baseline carries its transitive schema change', () => {
  const plan = planComponentRelease({
    graph: graph(),
    gateDefinitions: {},
    changedPaths: [],
    requestedComponents: ['api'],
    componentRuntimePaths: { api: [migration], ui: [] },
  });
  expect(plan.databaseImpact).toBeTrue();
});

test('an unrelated disabled schema component supplies no migration authority', () => {
  const isolated = graph();
  const store = isolated.components.find((one) => one.id === 'store');
  if (!store) throw new Error('Schema fixture absent');
  store.publication = {
    kind: 'check-only',
    enabled: false,
    readiness: 'unavailable',
    reason: 'not deployed',
  };
  isolated.components = isolated.components.filter(
    (one) => one.id !== 'api' && one.id !== 'types',
  );
  const plan = planComponentRelease({
    graph: isolated,
    gateDefinitions: {},
    changedPaths: [migration, 'ui/page.ts'],
    requestedComponents: ['ui'],
  });
  expect(plan.databaseImpact).toBeFalse();
});

test('a publishing application with a disabled schema dependency refuses', () => {
  const disabled = graph();
  const store = disabled.components.find((one) => one.id === 'store');
  if (!store) throw new Error('Schema fixture absent');
  store.publication = {
    kind: 'check-only',
    enabled: false,
    readiness: 'unavailable',
    reason: 'not deployed',
  };
  expect(() =>
    planComponentRelease({
      graph: disabled,
      gateDefinitions: {},
      changedPaths: [migration],
    }),
  ).toThrow('disabled-dependency');
});

test('forced full publication requires an actual declared database input change', () => {
  expect(
    planComponentRelease({
      graph: graph(),
      gateDefinitions: {},
      changedPaths: [],
      forceFull: true,
    }).databaseImpact,
  ).toBeFalse();
  expect(
    planComponentRelease({
      graph: graph(),
      gateDefinitions: {},
      changedPaths: [migration],
      forceFull: true,
    }).databaseImpact,
  ).toBeTrue();
});

test('unknown all-enabled inputs retain fail-closed database admission', () => {
  const plan = planComponentRelease({
    graph: graph(),
    gateDefinitions: {},
    changedPaths: ['toolchain.lock'],
  });
  expect(plan.selection?.published).toEqual(['api', 'ui']);
  expect(plan.databaseImpact).toBeTrue();
  expect(() =>
    planComponentRelease({
      graph: graph(),
      gateDefinitions: {},
      changedPaths: ['toolchain.lock'],
      requestedComponents: ['ui'],
    }),
  ).toThrow('unclassified-runtime-input');
});

test('a graph with only checks cannot authorize database mutation through unknown inputs', () => {
  const checks = graph();
  checks.components = checks.components.filter((one) => one.id === 'store');
  const plan = planComponentRelease({
    graph: checks,
    gateDefinitions: {},
    changedPaths: ['toolchain.lock'],
  });
  expect(plan.selection?.published).toEqual([]);
  expect(plan.databaseImpact).toBeFalse();
});
