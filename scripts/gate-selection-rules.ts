import type { GateSelectionRules } from './gate-selection.ts';
import { NATIVE_LANE_FILES } from './native-conformance.ts';
import { CORE_LANE_TESTS, RELEASE_LANE_TESTS } from './runtime-generation-lane.ts';

/** Where the installed lane's tests live in the source tree, under the names the lane lists them by. */
export function installedLaneSources(): string[] {
  return [
    ...RELEASE_LANE_TESTS.map((name) => `packages/sdk/release/test/${name}`),
    ...CORE_LANE_TESTS.map((name) => `packages/sdk/test/${name}`),
  ];
}

/**
 * This repository's answers to what a selective gate run may leave out.
 *
 * The tests under the root `test/` read the tree itself (what is tracked, how files import each
 * other, what ships) and the tests that reach the packed archive prove the bytes a consumer
 * installs; neither is described by what a test imports, so both run whatever changed. The gate
 * machinery is the scripts that run the stages and the fixtures they import: a change there is
 * proven by a whole run, since it decides what every other run proves.
 */
export const REPOSITORY_GATE_SELECTION_RULES: GateSelectionRules = {
  sources: ['packages/**/*.ts', 'packages/**/*.tsx', 'scripts/**/*.ts', 'test/**/*.ts'],
  packageManifest: 'packages/sdk/package.json',
  alwaysRun: (test, closure) =>
    test.startsWith('test/') || closure.has('test/fixtures/pack-sdk-artifact.ts'),
  machinery: [
    'scripts/gates.ts',
    'scripts/coverage-floor.ts',
    'scripts/native-conformance.ts',
    'scripts/runtime-generation-conformance.ts',
    'scripts/mixed-generation-conformance.ts',
  ],
  machineryRoots: ['scripts/', 'test/fixtures/'],
  versioned: ['package.json', 'packages/sdk/package.json', 'bun.lock'],
  nativeLane: NATIVE_LANE_FILES,
  installedLane: installedLaneSources(),
  /* The switch's Go module is built by one script; its own stage reads the same change. */
  sourceTrees: [{ prefix: 'traffic-switch/', readBy: 'scripts/traffic-switch.ts' }],
};
