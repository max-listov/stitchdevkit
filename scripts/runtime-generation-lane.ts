import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  bindInstalledTestImports,
  bindSharedTestSupport,
  type InstalledSourceRoot,
  type SharedTestSupport,
} from './installed-test-imports.ts';

/**
 * The runtime-generation lane replays the native-ownership and runtime-generation tests
 * against the PACKED packages, because a source checkout cannot show that an installed
 * archive is complete. This module is the lane's single description: which tests run,
 * and which source literals must be redirected to the installed archive.
 */

/** Release tests that run against the installed Release archive. */
export const RELEASE_LANE_TESTS: readonly string[] = [
  'pm2-wire-contract.test.ts',
  'pm2-wire-lifecycle.test.ts',
  'pm2-wire-recovery.test.ts',
  'pm2-wire-retirement.test.ts',
  'pm2-wire-node-context.test.ts',
  'release-wakeup-diagnostics.test.ts',
  'node-release-wakeup.test.ts',
  'wire-service-socket-state.test.ts',
  'wire-service-socket-deadline.test.ts',
  'observation-journal-compaction.test.ts',
  'runtime-generation.test.ts',
  'runtime-generation-engine.test.ts',
  'pm2-stop-policy-retirement.test.ts',
  'pm2-stop-policy-retirement-durability.test.ts',
  'pm2-stop-policy-retirement-native.test.ts',
  'pm2-forward-refusal.test.ts',
  'pm2-predecessor-stop-timeout.test.ts',
  'pm2-predecessor-stop-timeout-contract.test.ts',
  'host-apps-pm2-binding-observation.test.ts',
  'host-apps-pm2-observation-failure.test.ts',
  'host-apps-pm2-installed-observation.test.ts',
  'pm2-scope-fences.test.ts',
  'pm2-scope-native.test.ts',
  'pm2-predecessor-resources.test.ts',
  'pm2-resource-contract.test.ts',
  'pm2-resource-cgroup-native.test.ts',
  'pm2-predecessor-socket-release.test.ts',
  'pm2-predecessor-maintenance.test.ts',
  'pm2-predecessor-maintenance-recovery.test.ts',
  'maintenance-pm2-native.test.ts',
  'maintenance-pm2-native-second.test.ts',
  'maintenance-pm2-native-third.test.ts',
  'maintenance-pm2-native-fourth.test.ts',
  'maintenance-pm2-native-fifth.test.ts',
  'maintenance-pm2-native-sixth.test.ts',
  'pm2-predecessor-replacement.test.ts',
  'pm2-predecessor-replacement-strict.test.ts',
  'pm2-predecessor-replacement-recovery.test.ts',
  'pm2-predecessor-replacement-child.test.ts',
  'pm2-predecessor-replacement-listener.test.ts',
  'pm2-predecessor-replacement-successor.test.ts',
  'activation-checkpoint-order.test.ts',
  'predecessor-replacement-transport.test.ts',
  'database-maintenance-recovery.test.ts',
  'database-maintenance-history.test.ts',
  'database-maintenance-recovery-transport.test.ts',
  'database-maintenance-command-refusal.test.ts',
  'database-maintenance-operator-recovery.test.ts',
  'source-before-node-binding.test.ts',
  'accepted-observation-retirement.test.ts',
  'retired-observation-control.test.ts',
  'deployment-reservation-recovery.test.ts',
  'deployment-reservation-recovery-refusals.test.ts',
  'deployment-reservation-recovery-transport.test.ts',
  'systemd-supervisor.test.ts',
  'systemd-before-clock.test.ts',
  'epochs-systemd-resources.test.ts',
  'target-binding-strategy.test.ts',
  'gate-dedupe.test.ts',
  'gate-proof-boundary.test.ts',
  'read-only-client.test.ts',
  'release-verification-operation.test.ts',
  'release-terminal-result.test.ts',
  'public-probes-deploy-cli.test.ts',
  'installed-source-digest.test.ts',
  'consumer-owner-cli.test.ts',
  'consumer-owner-service.test.ts',
  'consumer-owner-install.test.ts',
  'consumer-update-issuer.test.ts',
  'consumer-update-issuer-local.test.ts',
  'node-native-process-proof.test.ts',
  'resident-consumer-filesystem.test.ts',
  'consumer-owner-lifetime.test.ts',
];

/** SDK tests that run against the installed SDK archive. */
export const CORE_LANE_TESTS: readonly string[] = [
  'consumer-owner-native.test.ts',
  'consumer-owner-native-admission.test.ts',
  'consumer-owner-native-proof.test.ts',
  'consumer-owner-native-cancellation.test.ts',
  'consumer-owner-native-recovery.test.ts',
  'consumer-owner-native-adoption.test.ts',
  'consumer-owner-darwin.test.ts',
  'consumer-owner-invocation.test.ts',
  'consumer-owner-state.test.ts',
];

/** Where the copied SDK tests live inside the consumer, beside the Release tests. */
export const CORE_TESTS_DIRECTORY = 'core-native';

/**
 * The modules the copied tests import from outside their own package: the helpers every test
 * package shares (temporary roots, the bounded process runner, `git` in a fixture repository, the privileged-test gate, the polling loop,
 * the run's prepared SDK descriptor).
 * Relative to the repository root. A module a copied test starts to import from the root
 * `test/fixtures` is listed here, or the lane has nothing to rebind it to.
 */
export const SHARED_TEST_SUPPORT_FILES: readonly string[] = [
  'test/fixtures/temp-root.ts',
  'test/fixtures/linux-cgroup.ts',
  'test/fixtures/run-process.ts',
  'test/fixtures/git.ts',
  'test/fixtures/native-required.ts',
  'test/fixtures/until.ts',
  'test/fixtures/fixture-timing.ts',
  'test/fixtures/prepared-sdk.ts',
];

/** Where the consumer keeps the copies, beside the copied tests. */
export const SHARED_TEST_SUPPORT_DIRECTORY = 'test-support';

/** Test file arguments for `bun test`, relative to the consumer root. */
export function laneTestArguments(): string[] {
  return [
    ...RELEASE_LANE_TESTS,
    ...CORE_LANE_TESTS.map((name) => path.posix.join(CORE_TESTS_DIRECTORY, name)),
  ];
}

/**
 * The lane's arguments for the tests whose source files are named: what a selective gate run
 * owes of the lane. A source path the lane does not replay is refused, since it would be run
 * nowhere while reading as run here.
 */
export function laneTestArgumentsOf(sources: readonly string[]): string[] {
  return sources.map((source) => {
    const name = path.posix.basename(source);
    const directory = path.posix.dirname(source);
    if (directory === 'packages/sdk/release/test' && RELEASE_LANE_TESTS.includes(name))
      return name;
    if (directory === 'packages/sdk/test' && CORE_LANE_TESTS.includes(name))
      return path.posix.join(CORE_TESTS_DIRECTORY, name);
    throw new Error(`The installed lane does not replay ${source}`);
  });
}

/**
 * The installed lane's own schedule: the time each of its files took when the lane ran it, under
 * the path it has in the consumer. Bun starts the slowest files first when it is given durations.
 * The source suite skips the native-owner proofs, so its schedule holds the time of a skip (0.1 s
 * for a file the lane runs for 90 s), and a lane scheduled from it started those files after every
 * short one and ended when the last of them did: 178 s for 1410 s of files on ten workers. The lane
 * is the only run that measures them, and it writes them here when `DEVKIT_INSTALLED_TIMINGS_OUT`
 * names a path outside the checkout — refreshing the schedule is copying that file over this one.
 */
export const INSTALLED_TIMINGS_FILE = path.resolve(
  import.meta.dir,
  '../test/installed-test-timings.json',
);
export const INSTALLED_TIMINGS_OUT_ENVIRONMENT = 'DEVKIT_INSTALLED_TIMINGS_OUT';

/** Where the installed packages and the consumer sit, which the substitutions point at. */
export interface InstalledLayout {
  consumer: string;
  installedDevkit: string;
  installedRelease: string;
  /** The installed updater entry, relative to the installed package root. */
  updaterEntry: string;
}

interface Substitution {
  /** The source literal, which must occur exactly once in the original test file. */
  literal: string;
  replacement: (layout: InstalledLayout) => string;
}

/**
 * Path literals a test resolves relative to its own location. A module import is rebound
 * generically by `bindInstalledTestImports`; these are the filesystem paths that point at
 * the source package and must point at the installed one. They are keyed by the file's
 * path inside its package's test directory.
 */
export const CORE_SUBSTITUTIONS: Record<string, Substitution[]> = {
  'fixtures/consumer-owner.ts': [
    {
      literal: "path.resolve(import.meta.dir, '../..')",
      replacement: ({ installedDevkit }) => JSON.stringify(installedDevkit),
    },
    {
      literal: "path.resolve(import.meta.dir, '../../src')",
      replacement: ({ installedDevkit }) =>
        JSON.stringify(path.join(installedDevkit, 'src')),
    },
    {
      literal: "path.resolve(import.meta.dir, '../../../..')",
      replacement: ({ consumer }) => JSON.stringify(consumer),
    },
  ],
  'consumer-owner-native.test.ts': [
    {
      literal: "path.resolve(import.meta.dir, '../src/update-cli.ts')",
      replacement: ({ installedDevkit, updaterEntry }) =>
        JSON.stringify(path.join(installedDevkit, updaterEntry)),
    },
  ],
};

/** The copied Next fixture retains the source workspace's declared test versions. */
export const RELEASE_SUBSTITUTIONS: Record<string, Substitution[]> = {
  'fixtures/next-pm2-app.ts': [
    {
      literal: "'../../../../../package.json'",
      replacement: ({ consumer }) =>
        JSON.stringify(path.join(consumer, 'fixture-workspace.json')),
    },
  ],
};

/**
 * Replace a literal that must be there. A bare `String.replace` returns the input
 * unchanged when the source drifts, and a packed lane that quietly ran the source tree
 * would report `passed` about archives it never read.
 */
export function replaceFound(
  source: string,
  literal: string,
  replacement: string,
  where: string,
): string {
  const occurrences = source.split(literal).length - 1;
  if (occurrences !== 1)
    throw new Error(
      `${where}: expected the source literal ${literal} exactly once, found ${occurrences}. Update the lane's substitution to the test's current text.`,
    );
  return source.replace(literal, () => replacement);
}

/** One test file as the installed lane runs it. */
export function adaptLaneFile(input: {
  source: string;
  name: string;
  fromDirectory: string;
  sourceRoots: readonly InstalledSourceRoot[];
  substitutions: Record<string, Substitution[]>;
  layout: InstalledLayout;
}): string {
  let adapted = bindInstalledTestImports(
    input.source,
    input.fromDirectory,
    input.sourceRoots,
  );
  for (const substitution of input.substitutions[input.name] ?? [])
    adapted = replaceFound(
      adapted,
      substitution.literal,
      substitution.replacement(input.layout),
      input.name,
    );
  return adapted;
}

/**
 * Copy a package's whole test directory into the consumer and rebind every TypeScript
 * file in it. Copying the directory rather than a hand-kept list of fixtures means a
 * fixture a test starts to use is present without a second list to keep in step.
 * Every declared substitution must have met its file.
 */
async function installTestDirectory(input: {
  from: string;
  to: string;
  sourceRoots: readonly InstalledSourceRoot[];
  substitutions: Record<string, Substitution[]>;
  layout: InstalledLayout;
  shared: readonly SharedTestSupport[];
}): Promise<void> {
  await mkdir(input.to, { recursive: true });
  await cp(input.from, input.to, { recursive: true });
  const typescript = new Bun.Glob('**/*.ts');
  const applied = new Set<string>();
  for await (const name of typescript.scan({ cwd: input.from })) {
    const original = await readFile(path.join(input.from, name), 'utf8');
    const adapted = adaptLaneFile({
      ...input,
      fromDirectory: path.dirname(path.join(input.from, name)),
      source: bindSharedTestSupport(
        original,
        path.dirname(path.join(input.from, name)),
        input.shared,
      ),
      name,
    });
    if (name in input.substitutions) applied.add(name);
    if (adapted !== original) await writeFile(path.join(input.to, name), adapted);
  }
  const unmet = Object.keys(input.substitutions).filter((name) => !applied.has(name));
  if (unmet.length > 0)
    throw new Error(`Lane substitutions name test files that do not exist: ${unmet}`);
}

/** Put both packages' tests, rebound to the installed archives, into the consumer. */
export async function installLaneTests(input: {
  source: string;
  layout: InstalledLayout;
}): Promise<void> {
  const { source, layout } = input;
  const shared: SharedTestSupport[] = SHARED_TEST_SUPPORT_FILES.map((file) => ({
    source: path.join(source, file).replace(/\.ts$/u, ''),
    installed: path.join(
      layout.consumer,
      SHARED_TEST_SUPPORT_DIRECTORY,
      path.basename(file, '.ts'),
    ),
  }));
  await mkdir(path.join(layout.consumer, SHARED_TEST_SUPPORT_DIRECTORY), {
    recursive: true,
  });
  for (const support of shared)
    await cp(`${support.source}.ts`, `${support.installed}.ts`);
  // Owning package support sits outside Release's domain source directory.
  // Resolve it from the author's location before rebinding domain imports.
  const operationalFixtures: readonly SharedTestSupport[] = [
    'maintenance-verification-cli',
    'maintenance-verification-config',
  ].map((module) => ({
    source: path.join(source, 'packages/sdk/release/test/fixtures', module),
    installed: path.join(layout.installedRelease, 'test/fixtures', module),
  }));
  const installedImports: readonly SharedTestSupport[] = [
    ...shared,
    ...operationalFixtures,
  ];
  const sourceRoots: readonly InstalledSourceRoot[] = [
    {
      source: path.join(source, 'packages/sdk/src'),
      installed: path.join(layout.installedDevkit, 'src'),
    },
    {
      source: path.join(source, 'packages/sdk/release/src'),
      installed: path.join(layout.installedRelease, 'src'),
    },
  ];
  await installTestDirectory({
    from: path.join(source, 'packages/sdk/test'),
    to: path.join(layout.consumer, CORE_TESTS_DIRECTORY),
    sourceRoots,
    substitutions: CORE_SUBSTITUTIONS,
    layout,
    shared: installedImports,
  });
  await installTestDirectory({
    from: path.join(source, 'packages/sdk/release/test'),
    to: layout.consumer,
    sourceRoots,
    substitutions: RELEASE_SUBSTITUTIONS,
    layout,
    shared: installedImports,
  });
  // These SDK-owned operational fixtures retain ordinary static dependency resolution.
  // Placing the atomic writer in the consumer would add a second application loader.
  for (const fixture of operationalFixtures) {
    await mkdir(path.dirname(fixture.installed), { recursive: true });
    // The copy sits inside the installed package, where its sources are emitted JavaScript.
    await writeFile(
      `${fixture.installed}.ts`,
      bindInstalledTestImports(
        await readFile(`${fixture.source}.ts`, 'utf8'),
        path.dirname(fixture.source),
        sourceRoots,
      ),
    );
    await rm(
      path.join(layout.consumer, 'fixtures', `${path.basename(fixture.source)}.ts`),
    );
  }
}
