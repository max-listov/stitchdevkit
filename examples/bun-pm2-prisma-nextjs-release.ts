/**
 * Example: single-version CalVer release declaration for a two-process
 * Bun + PM2 + Prisma + Next.js monorepo (`api` + `web`) where
 * `defineReleaseDeployConfig` infers `componentGraph.components[].outputs`
 * directly from `project.processes[].outputs`.
 *
 * Run: `bun examples/bun-pm2-prisma-nextjs-release.ts`
 */
import path from 'node:path';
import {
  createHttpProbe,
  createJsonProbe,
  defineReleaseDeployConfig,
  defineReleaseProject,
  httpAvailabilityMeasurement,
  type ProductReleaseDeclaration,
} from 'stitchdevkit/release';
import {
  createBunRuntimeAdapter,
  createCommandMigrationAdapter,
  createPm2Supervisor,
} from 'stitchdevkit/release/adapters';

const exampleRoot = path.resolve('/srv/example-shop-checkout');
const MIB = 1024 ** 2;

export const productUnit = {
  id: 'example-shop',
  kind: 'application',
  manifest: 'package.json',
  tagPrefix: 'v',
  changelog: 'CHANGELOG.md',
  versionStrategy: { kind: 'calendar', timeZone: 'UTC' },
  shippingPaths: [
    'package.json',
    'bun.lock',
    'packages',
    'scripts',
    'ecosystem.config.cjs',
  ],
  targets: ['linux-x64'],
  members: [],
} satisfies ProductReleaseDeclaration['unit'];

export const exampleReleaseProject = defineReleaseProject({
  id: 'example-shop',
  branch: 'main',
  sshHost: 'example-host',
  sshAgent: 'none',
  repositoryRoot: '/srv/example-shop/repo',
  runtimeRoot: '/srv/example-shop',
  environmentFile: '/srv/example-shop/state/.env',
  environmentLink: '.env',
  verificationReportFile: 'run/verification.json',
  attemptReportFile: 'run/attempt.json',
  bootstrapSeedMarkerFile: 'run/bootstrap.json',
  stateDirectories: ['run', 'logs', 'uploads'],
  retainedReleases: 3,
  lockWaitSeconds: 30,
  runtime: createBunRuntimeAdapter({
    packageFile: productUnit.manifest,
    lockfile: 'bun.lock',
  }),
  processSupervisor: createPm2Supervisor(),
  hostApps: { enabled: true },
  observation: {
    enabled: true,
    deploymentId: 'primary',
    environment: 'production',
  },
  processActivation: { targetBindingStrategy: 'disruptive' },
  availabilityMeasurement: httpAvailabilityMeasurement({
    probeId: 'web',
    targets: [
      { id: 'api', url: 'http://127.0.0.1:4000/api/health' },
      { id: 'web', url: 'http://127.0.0.1:3000/login' },
    ],
    sampleIntervalMs: 3_000,
    preWindowMs: 3_000,
    postWindowMs: 9_000,
    timeoutMs: 300_000,
  }),
  productRelease: {
    unit: productUnit,
    target: 'linux-x64',
    registryFile: '/srv/example-shop/state/runtime/product-release-registry.json',
  },
  runtimeManifest: {
    policy: {
      mode: 'production',
      dev: false,
      watch: false,
      hmr: false,
      build: false,
      typecheck: false,
    },
    targets: [
      {
        kind: 'pm2',
        id: 'api',
        processName: 'example-shop-api',
        lifecycle: 'continuous',
        criticality: 'critical',
        probes: ['api'],
        resourceBudget: { memoryMb: 512, cpuPercent: 100 },
      },
      {
        kind: 'pm2',
        id: 'web',
        processName: 'example-shop-web',
        lifecycle: 'continuous',
        criticality: 'critical',
        probes: ['web'],
        resourceBudget: { memoryMb: 512, cpuPercent: 100 },
      },
    ],
    routes: [],
  },
  candidate: { ttlSeconds: 3_600, identityFiles: ['package.json', 'bun.lock'] },
  commands: {
    install: { executable: 'bun', args: ['install', '--frozen-lockfile'] },
    generate: { executable: 'bun', args: ['run', 'db:generate'] },
    gates: { executable: 'bun', args: ['run', 'check'] },
    build: { executable: 'bun', args: ['run', 'build'] },
  },
  componentCommands: {
    gates: {
      source: {
        executable: 'bun',
        args: ['run', 'check'],
        phase: 'validate',
        dependsOn: [],
        execution: 'source',
      },
    },
    builds: {
      'api-build': {
        executable: 'bun',
        args: ['run', 'build:api'],
        dependsOn: [],
      },
      'web-build': {
        executable: 'bun',
        args: ['run', 'build:web'],
        dependsOn: [],
      },
    },
  },
  migrations: {
    engine: 'prisma',
    root: 'packages/db/prisma/migrations',
    lockFile: 'packages/db/prisma/migrations/migration_lock.toml',
  },
  database: {
    adapter: createCommandMigrationAdapter({
      id: 'prisma-migrations',
      status: { executable: 'bun', args: ['run', 'db:status'] },
      pendingLinePattern:
        'Following migration have not yet been applied:\\s*\\n([\\s\\S]+)',
      migrationsRoot: 'packages/db/prisma/migrations',
      migrationFile: 'migration.sql',
      unsafeSqlPattern: '\\b(DROP\\s+(TABLE|COLUMN)|TRUNCATE)\\b',
    }),
    migrate: { executable: 'bun', args: ['run', 'db:deploy'] },
  },
  runtimeErrorSignals: { errorLog: ['startup failed', 'unhandled'] },
  processes: [
    {
      name: 'example-shop-api',
      cwd: 'packages/backend',
      executable: 'packages/backend/dist/index.js',
      outputs: ['packages/backend/dist'],
      runtimeStatePaths: [],
      stateRootEnv: [],
      portEnv: ['API_PORT'],
      stopTimeoutMs: 15_000,
      restart: {
        maxMemoryBytes: 512 * MIB,
        minUptimeMs: 60_000,
        maxRestarts: 10,
        backoffMs: 100,
      },
      logs: {
        out: 'logs/api-out.log',
        error: 'logs/api-error.log',
        combined: 'logs/api.log',
      },
    },
    {
      name: 'example-shop-web',
      cwd: 'packages/web',
      executable: 'packages/web/node_modules/.bin/next',
      args: ['start'],
      outputs: ['packages/web/.next'],
      runtimeStatePaths: ['packages/web/.next/cache'],
      stateRootEnv: [],
      portEnv: ['PORT'],
      restart: {
        maxMemoryBytes: 512 * MIB,
        minUptimeMs: 60_000,
        maxRestarts: 10,
        backoffMs: 100,
      },
      logs: {
        out: 'logs/web-out.log',
        error: 'logs/web-error.log',
        combined: 'logs/web.log',
      },
    },
  ],
  probes: [
    createJsonProbe({
      id: 'api',
      url: 'http://127.0.0.1:4000/api/health',
      expectedStatus: 200,
      phase: 'post-activation',
      equals: { status: 'healthy' },
    }),
    createHttpProbe({
      id: 'web',
      url: 'http://127.0.0.1:3000/login',
      expectedStatus: 200,
      phase: 'post-activation',
    }),
  ],
  recovery: {
    verificationFailure: {
      withoutDatabaseChanges: 'manual',
      withDatabaseChanges: 'manual',
    },
  },
});

export const exampleDeployConfig = defineReleaseDeployConfig({
  project: exampleReleaseProject,
  projectRoot: exampleRoot,
  artifactRoot: path.join(exampleRoot, '.release-artifacts'),
  runnerEntrypoint: path.join(exampleRoot, 'scripts/releases/runner.ts'),
  componentGraph: {
    schemaVersion: 2,
    ignoredPaths: ['docs/**', 'README.md'],
    universalGates: ['source'],
    universalProbes: ['api', 'web'],
    databaseInputs: ['bun.lock', 'packages/db/**'],
    components: [
      { id: 'db', inputs: ['packages/db/**'] },
      {
        id: 'api',
        inputs: ['packages/backend/**'],
        builds: ['api-build'],
        processes: ['example-shop-api'],
        probes: ['api'],
        dependencies: ['db'],
      },
      {
        id: 'web',
        inputs: ['packages/web/**'],
        builds: ['web-build'],
        processes: ['example-shop-web'],
        probes: ['web'],
        dependencies: ['db'],
      },
    ],
  },
});

if (import.meta.main) {
  console.log(
    JSON.stringify(
      {
        project: exampleDeployConfig.project.id,
        components: exampleDeployConfig.componentGraph?.components.map((component) => ({
          id: component.id,
          outputs: component.outputs,
        })),
      },
      null,
      2,
    ),
  );
}
