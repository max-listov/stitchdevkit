import { beforeEach } from 'bun:test';
import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { writeFileExactMode } from 'stitchdevkit';
import { z } from 'zod';
import { git } from '../../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type {
  ReleaseProcessSupervisor,
  ReleaseRuntimeAdapter,
} from '../src/contract/adapters.ts';
import type {
  ReachableReleaseProject,
  RepositoryReleaseProject,
} from '../src/contract/project.ts';
import {
  type ReleaseOptions,
  ReleaseOptionsSchema,
} from '../src/engine/options-schema.ts';
import { refuseHostPm2Handoff } from '../src/engine/stages/supervisor-handoff.ts';
import {
  type ComponentReleasePlan,
  ComponentReleasePlanSchema,
} from '../src/plan/component-plan-contract.ts';
import {
  type ExecutedGateEvidence,
  executeReleaseGates,
} from '../src/plan/gate-execution.ts';
import type { ReleaseProcessSnapshot } from '../src/process/process-binding.ts';
import { overrideReleaseCapacity } from '../src/release/capacity.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { publishOnce } from './fixtures/publish-once.ts';

export interface ReleaseFixture {
  root: string;
  publisherRoot: string;
  repositoryRoot: string;
  runtimeRoot: string;
  environmentFile: string;
  sha: string;
  project: ReachableReleaseProject;
  options: ReleaseOptions;
}

const runtime: ReleaseRuntimeAdapter = {
  id: 'fixture-runtime',
  inspect: async () => ({
    name: 'bun',
    version: Bun.version,
    lockfileSha256: '0'.repeat(64),
  }),
  assertCurrent: async () => ({
    name: 'bun',
    version: Bun.version,
    lockfileSha256: '0'.repeat(64),
  }),
};

export const fixtureReleasePlan = ComponentReleasePlanSchema.parse({
  schemaVersion: 5,
  kind: 'full',
  reason: 'fixture full release',
  changedPaths: ['package.json'],
  adoptionPaths: [],
  controlPlanePaths: [],
  components: ['fixture'],
  gates: ['fixture-gate'],
  builds: ['fixture-build'],
  outputs: ['build-output'],
  reusedOutputs: [],
  processes: ['fixture-api'],
  processOutputs: { 'fixture-api': ['build-output'] },
  probes: [],
  databaseImpact: true,
});

/**
 * The fixture cleans up after itself, because remembering to is not a mechanism.
 *
 * A root left to the test is leaked by every test that forgets it and by every run
 * that dies between `mkdtemp` and the first `expect`: nearly four thousand release
 * trees once accumulated and filled the disk, which then reddened the
 * capacity-retention gate — a real gate failing for a reason that had nothing to do
 * with the code it guards, which is the worst kind of red. So a caller registers
 * nothing: the root is created through the shared helper, which removes it after
 * the test.
 */
const tempRoot = temporaryRoots();
const fileTempRoot = temporaryRoots({ lifetime: 'file' });

/**
 * Every fixture reasons about the planner, never about this machine.
 *
 * Retention plans against real free space, which is right in production and
 * wrong in a suite: an unrelated project filling the disk turned a plan that
 * asserts `completed` into `insufficient-headroom`, and the assertion was lost
 * either way. The pressure a test reasons about is now the pressure it states —
 * the tests that want a full disk say so and are stronger for it.
 */
beforeEach(() => {
  overrideReleaseCapacity({
    totalBytes: 1_000_000_000_000,
    freeBytes: 900_000_000_000,
  });
});

/**
 * Sealed evidence from an actual run of this project's gates on these bytes.
 *
 * A test that wants an artifact has to run the gates, because that is now the
 * only way to get a receipt — which is the point: the list used to be typed out
 * beside the call, and a receipt built from a typed-out list proves nothing
 * that a comment would not.
 */
export async function executedGatesFor(input: {
  project: RepositoryReleaseProject;
  releaseRoot: string;
  plan?: ComponentReleasePlan | null;
  /** Outputs the plan names beyond the fixture's own, for an artifact that packs them. */
  outputs?: readonly string[];
}): Promise<ExecutedGateEvidence> {
  const plan = input.plan ?? fixtureReleasePlan;
  return await executeReleaseGates({
    project: input.project,
    projectRoot: input.releaseRoot,
    plan: input.outputs ? { ...plan, outputs: [...input.outputs] } : plan,
  });
}

/**
 * The fixture application listens on no port and is reached by no route, and its passport
 * says so: a test that declares either passes the placement it means.
 */
export const FIXTURE_PLACEMENT = {
  ports: { notApplicable: 'the fixture application listens on no port' },
  routes: { notApplicable: 'the fixture application is reached by no route' },
};

/**
 * The fixture's passport, with whatever sites the test places on this node.
 *
 * Exported because a placement is a property of a *commit*: a test that proves a
 * route follows the passport changes the document and commits it, exactly as a
 * product would, rather than passing a different number to the same release.
 */
export async function writeFixturePassport(
  publisherRoot: string,
  sites: readonly unknown[],
  /* A placed site is a port and a route: such a fixture declares both. */
  placement: Record<string, { notApplicable: string }> = sites.length > 0
    ? {}
    : FIXTURE_PLACEMENT,
): Promise<void> {
  const domain = {
    ...(sites.length > 0 ? { sites } : {}),
    ...(Object.keys(placement).length > 0 ? { placement } : {}),
  };
  await writeFile(
    path.join(publisherRoot, '.passport.json'),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        identity: { repositoryId: FIXTURE_REPOSITORY_ID },
        ...(Object.keys(domain).length > 0 ? { domain } : {}),
      },
      null,
      2,
    )}\n`,
  );
}

/*
 * The supervisors these fixtures build are doubles, so a release after one whose manifest names
 * PM2 targets would hand those targets to the real PM2 of the host running the test — a daemon
 * shared by every worker, which once turned an activation test red with a 60-second query.
 * Refused for every file that imports this module; a test whose release hands off runs it
 * through `fixtures/release-without-pm2.ts`, which answers the commands and keeps them.
 */
refuseHostPm2Handoff(
  'the supervisor is a test double; run this release through test/fixtures/release-without-pm2.ts',
);

const TEMPLATE_META_FILE = '.fixture-template.json';
const TEMPLATE_UPSTREAM_PLACEHOLDER = '__FIXTURE_UPSTREAM_URL__';
const TEMPLATE_HOLD_LIMIT_MS = 60_000;

const ReleaseFixtureTemplateMetaSchema = z.object({
  sha: z.string().regex(/^[0-9a-f]{40}$/),
  publisherConfig: z.string().min(1),
  repositoryConfig: z.string().min(1),
});

interface ReleaseFixtureTemplate {
  dir: string;
  sha: string;
  publisherConfig: string;
  repositoryConfig: string;
}

const templatePromises = new Map<string, Promise<ReleaseFixtureTemplate>>();
let projectFixtureSelfBytes: Promise<Buffer> | null = null;

async function populateFixtureWorkspace(
  publisherRoot: string,
  sites: readonly unknown[],
  placement: Record<string, { notApplicable: string }> | undefined,
): Promise<void> {
  await writeFile(
    path.join(publisherRoot, 'package.json'),
    `${JSON.stringify(
      {
        name: 'release-fixture',
        private: true,
        type: 'module',
        scripts: {
          check: 'printf "check\\n"',
          test: 'printf "test\\n"',
          'test:lifecycle': 'printf "lifecycle\\n"',
          build: 'bun scripts/build.ts',
        },
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(path.join(publisherRoot, 'bun.lock'), 'fixture-lock\n');
  /* Every checkout of this fixture says which repository it is, as a real one does. */
  await writeFixturePassport(publisherRoot, sites, placement);
  await mkdir(path.join(publisherRoot, 'scripts'), { recursive: true });
  await writeFile(
    path.join(publisherRoot, 'scripts/build.ts'),
    [
      "import { mkdir } from 'node:fs/promises';",
      "await mkdir('.build-cache', { recursive: true });",
      "await Bun.write('.build-cache/value', 'built');",
      "await Bun.write('build-output', 'built');",
      "await Bun.write('release-environment.json', JSON.stringify({sha:process.env.DEVKIT_RELEASE_SHA,root:process.env.DEVKIT_RELEASE_ROOT,state:process.env.DEVKIT_RELEASE_STATE_ROOT}));",
      /* A built output that genuinely reads a declared name, for the gate that asks. */
      "await Bun.write('port-reader.js', 'const port = process.env.FIXTURE_PORT;\\nexport default port;\\n');",
      /*
       * Content rendered from declared build data — the ordinary case the third
       * input category exists for. Absent data renders the honest placeholder,
       * so every fixture that declares none still builds.
       */
      'const catalog = process.env.FIXTURE_CATALOG;',
      "await Bun.write('catalog-page.html', catalog ? await Bun.file(catalog + '/items.json').text() : 'no-data');",
      /* What the build itself observed about the bounds it ran under. */
      "import { readlink } from 'node:fs/promises';",
      "await Bun.write('build-bounds-observed.json', JSON.stringify({netns: await readlink('/proc/self/ns/net').catch(() => null)}));",
      /* A site of ready files, for the releases that serve one: pages, a hashed asset, a 404 page. */
      "await mkdir('site/_assets', { recursive: true });",
      "await Bun.write('site/index.html', '<h1>home</h1>');",
      "await Bun.write('site/about.html', '<h1>about ' + (process.env.DEVKIT_RELEASE_SHA ?? '') + '</h1>');",
      "await Bun.write('site/404.html', '<h1>not here</h1>');",
      "await Bun.write('site/_assets/app.3f9a.js', 'export default 1;\\n');",
    ].join('\n'),
  );
  await writeFile(
    path.join(publisherRoot, 'scripts/seed.ts'),
    [
      "import path from 'node:path';",
      'const root = process.env.RUNTIME_DATA_ROOT;',
      "if (!root) throw new Error('RUNTIME_DATA_ROOT is required');",
      "const countPath = path.join(root, 'runtime', 'seed-count');",
      'const count = (await Bun.file(countPath).exists()) ? Number(await Bun.file(countPath).text()) : 0;',
      'await Bun.write(countPath, String(count + 1));',
      "await Bun.write(path.join(root, 'data', 'seeded'), 'yes');",
    ].join('\n'),
  );
  await writeFile(
    path.join(publisherRoot, '.gitignore'),
    /* no .release.json here on purpose: the engine must tolerate its own
     metadata without requiring a project gitignore line */
    '.env\n.build-cache\nbuild-output\nrelease-environment.json\nbuild-bounds-observed.json\nport-reader.js\ncatalog-page.html\nsite\n',
  );
}

async function buildReleaseFixtureTemplate(
  scratch: string,
  sites: readonly unknown[],
  placement: Record<string, { notApplicable: string }> | undefined,
): Promise<void> {
  const upstreamRoot = path.join(scratch, 'upstream.git');
  const publisherRoot = path.join(scratch, 'publisher');
  const repositoryRoot = path.join(scratch, 'repository.git');
  await git(scratch, 'init', '--bare', '--initial-branch=main', upstreamRoot);
  await git(
    scratch,
    'clone',
    '--config',
    'user.email=release-test@example.com',
    '--config',
    'user.name=Release Test',
    upstreamRoot,
    publisherRoot,
  );
  await populateFixtureWorkspace(publisherRoot, sites, placement);
  await git(publisherRoot, 'add', '.');
  await git(publisherRoot, 'commit', '-m', 'fixture release');
  await git(publisherRoot, 'push', '-u', 'origin', 'main');
  await git(scratch, 'clone', '--bare', upstreamRoot, repositoryRoot);
  const sha = await git(publisherRoot, 'rev-parse', 'HEAD');
  const publisherConfigPath = path.join(publisherRoot, '.git', 'config');
  const repositoryConfigPath = path.join(repositoryRoot, 'config');
  const [rawPublisherConfig, rawRepositoryConfig] = await Promise.all([
    readFile(publisherConfigPath, 'utf8'),
    readFile(repositoryConfigPath, 'utf8'),
  ]);
  const targetUrl = `url = ${upstreamRoot}`;
  if (!rawPublisherConfig.includes(targetUrl))
    throw new Error(`Expected remote origin url in ${publisherConfigPath}`);
  if (!rawRepositoryConfig.includes(targetUrl))
    throw new Error(`Expected remote origin url in ${repositoryConfigPath}`);
  const publisherConfig = rawPublisherConfig.replace(
    targetUrl,
    () => `url = ${TEMPLATE_UPSTREAM_PLACEHOLDER}`,
  );
  const repositoryConfig = rawRepositoryConfig.replace(
    targetUrl,
    () => `url = ${TEMPLATE_UPSTREAM_PLACEHOLDER}`,
  );
  await Promise.all([
    writeFile(publisherConfigPath, publisherConfig),
    writeFile(repositoryConfigPath, repositoryConfig),
    writeFile(
      path.join(scratch, TEMPLATE_META_FILE),
      JSON.stringify({ sha, publisherConfig, repositoryConfig }),
    ),
  ]);
}

function releaseFixtureTemplate(
  sites: readonly unknown[],
  placement: Record<string, { notApplicable: string }> | undefined,
): Promise<ReleaseFixtureTemplate> {
  const variant = JSON.stringify({
    sites,
    ...(placement === undefined ? {} : { placement }),
  });
  const existing = templatePromises.get(variant);
  if (existing) return existing;
  const promise = (async () => {
    projectFixtureSelfBytes ??= readFile(
      path.join(import.meta.dir, 'project-fixture.ts'),
    );
    const selfBytes = await projectFixtureSelfBytes;
    const key = createHash('sha256')
      .update('release-fixture-template-v2\0')
      .update(selfBytes)
      .update('\0')
      .update(variant)
      .digest('hex')
      .slice(0, 16);
    const dir = path.join(
      os.tmpdir(),
      `devkit-release-fixture-template-${process.getuid?.() ?? 'shared'}`,
      `template-${key}`,
    );
    await publishOnce(
      dir,
      (scratch) => buildReleaseFixtureTemplate(scratch, sites, placement),
      TEMPLATE_HOLD_LIMIT_MS,
    );
    const meta = ReleaseFixtureTemplateMetaSchema.parse(
      JSON.parse(await readFile(path.join(dir, TEMPLATE_META_FILE), 'utf8')),
    );
    return { dir, ...meta };
  })().catch((error: unknown) => {
    templatePromises.delete(variant);
    throw error;
  });
  templatePromises.set(variant, promise);
  return promise;
}

export async function createReleaseFixture(
  input: {
    retainedReleases?: number;
    sites?: readonly unknown[];
    /** The halves of the placement the passport says the product has none of. */
    placement?: Record<string, { notApplicable: string }>;
    lifetime?: 'test' | 'file';
  } = {},
): Promise<ReleaseFixture> {
  const root = await (input.lifetime === 'file' ? fileTempRoot : tempRoot)(
    'stitchdevkit-release-engine-',
  );
  const publisherRoot = path.join(root, 'publisher');
  const upstreamRoot = path.join(root, 'upstream.git');
  const repositoryRoot = path.join(root, 'repository.git');
  const runtimeRoot = path.join(root, 'runtime');
  const environmentFile = path.join(root, 'environment');
  const template = await releaseFixtureTemplate(input.sites ?? [], input.placement);
  await Promise.all([
    cp(path.join(template.dir, 'upstream.git'), upstreamRoot, { recursive: true }),
    cp(path.join(template.dir, 'publisher'), publisherRoot, { recursive: true }),
    cp(path.join(template.dir, 'repository.git'), repositoryRoot, { recursive: true }),
  ]);
  await Promise.all([
    writeFile(
      path.join(publisherRoot, '.git', 'config'),
      template.publisherConfig.replace(TEMPLATE_UPSTREAM_PLACEHOLDER, () => upstreamRoot),
    ),
    writeFile(
      path.join(repositoryRoot, 'config'),
      template.repositoryConfig.replace(
        TEMPLATE_UPSTREAM_PLACEHOLDER,
        () => upstreamRoot,
      ),
    ),
    writeFileExactMode(environmentFile, 'FIXTURE=true\n', { mode: 0o600 }),
  ]);
  const sha = template.sha;
  let processSnapshots: Record<string, ReleaseProcessSnapshot> = {};
  const processSupervisor: ReleaseProcessSupervisor = {
    id: 'fixture-supervisor',
    runtimeBindings: {
      kind: 'systemd',
      processes: { 'fixture-api': { unit: 'fixture-api.service' } },
    },
    capabilities: { targetBindingHandoff: true },
    async inspect() {
      return processSnapshots;
    },
    async plan(_context, input) {
      return {
        'fixture-api': input.selectedProcesses.includes('fixture-api')
          ? { action: 'reconcile', reason: 'target-binding-change' }
          : { action: 'skip', reason: 'unselected' },
      };
    },
    async activate(_context, input) {
      const actions: Record<string, 'reconcile' | 'reload' | 'skip'> = {};
      const after = { ...processSnapshots };
      for (const process of ['fixture-api']) {
        const binding = input.bindings[process];
        if (!binding) throw new Error(`Fixture binding is missing: ${process}`);
        const selected = input.selectedProcesses.includes(process);
        actions[process] = selected ? 'reconcile' : 'skip';
        if (selected) {
          after[process] = {
            pid: 100,
            restartCount: 0,
            startedAt: 1,
            startTime: {
              status: 'known',
              value: 1,
              domain: 'unix-epoch',
              unit: 'milliseconds',
            },
            status: 'online',
            cwd: binding.releaseRoot,
            executable: path.join(binding.releaseRoot, 'build-output'),
            releaseSha: binding.sha,
            releaseRoot: binding.releaseRoot,
            definitionCanonical: true,
          };
        }
      }
      processSnapshots = after;
      if (!input.sameRelease) await input.switchCurrent();
      const previous = input.before['fixture-api'];
      const target = input.bindings['fixture-api'];
      return {
        actions,
        after,
        observation: 'complete',
        handoff:
          previous && target
            ? {
                mode: 'target-binding',
                previousShas: [previous.releaseSha],
                targetSha: target.sha,
                states: [
                  'old-serving',
                  'target-starting',
                  'target-ready',
                  'traffic-switched',
                  'old-stopped',
                ],
              }
            : null,
      };
    },
    async assertHealthy() {},
  };
  const project = boundReleaseProject({
    id: 'fixture',
    runtimeErrorSignals: {
      errorLog: ['\\bReferenceError\\b'],
      combinedLog: [],
    },
    branch: 'main',
    sshHost: 'fixture',
    githubWorkflow: 'deploy.yml',
    repositoryRoot,
    runtimeRoot,
    environmentFile,
    environmentLink: '.env',
    verificationReportFile: 'runtime/verification.json',
    attemptReportFile: 'runtime/attempt.json',
    bootstrapSeedMarkerFile: 'runtime/bootstrap.json',
    stateDirectories: ['data', 'logs', 'runtime', 'build-cache'],
    retainedReleases: input.retainedReleases ?? 1,
    lockWaitSeconds: 60,
    runtime,
    processSupervisor,
    componentCommands: {
      gates: {
        'fixture-gate': {
          executable: 'printf',
          args: ['gates\n'],
          phase: 'validate',
          dependsOn: [],
        },
      },
      builds: {
        'fixture-build': { executable: 'bun', args: ['scripts/build.ts'] },
      },
    },
    commands: {
      gates: { executable: 'printf', args: ['gates\n'] },
      install: { executable: 'printf', args: ['install\n'] },
      build: { executable: 'bun', args: ['scripts/build.ts'] },
    },
    buildCaches: [
      {
        id: 'fixture-build',
        candidatePath: '.build-cache',
        statePath: 'build-cache/fixture',
        keyFiles: ['bun.lock'],
      },
    ],
    candidate: {
      ttlSeconds: 86400,
      identityFiles: ['bun.lock'],
    },
    database: {
      adapter: {
        id: 'fixture-database',
        safetyPolicy: () => ({
          migrationsRoot: 'migrations',
          migrationFile: 'migration.sql',
          unsafeSqlPattern: 'DROP TABLE',
          reviewedMigrations: [],
        }),
        inspect: async () => ({ ready: true, pending: [], details: 'ready' }),
        assertSafe: async () => [],
      },
      migrate: { executable: 'printf', args: ['migrate\n'] },
      seed: { executable: 'bun', args: ['scripts/seed.ts'] },
    },
    processes: [
      {
        name: 'fixture-api',
        cwd: '.',
        executable: 'build-output',
        outputs: ['build-output'],
        stateRootEnv: ['RUNTIME_DATA_ROOT'],
        logs: {
          out: 'logs/out.log',
          error: 'logs/error.log',
          combined: 'logs/combined.log',
        },
      },
    ],
    probes: [],
    recovery: {
      verificationFailure: {
        withoutDatabaseChanges: 'rollback',
        withDatabaseChanges: 'manual',
      },
    },
  });
  const nodeProfileFile = path.join(root, 'node-profile.json');
  await writeFile(
    nodeProfileFile,
    JSON.stringify({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'fixture-node',
      environment: 'test',
      stateRoot: path.join(root, 'node-state'),
    }),
  );
  const options = ReleaseOptionsSchema.parse({
    command: 'bootstrap',
    sha,
    project,
    processMode: 'filesystem',
    nodeProfileFile,
    runnerSha256: '0'.repeat(64),
    transportRunId: 'fixture-run',
    plan: fixtureReleasePlan,
  });
  return {
    root,
    publisherRoot,
    repositoryRoot,
    runtimeRoot,
    environmentFile,
    sha,
    project,
    options,
  };
}

/**
 * The declaration a prepared release always carries, written where the checkout
 * puts it.
 *
 * A real release materialises its manifest over a tree that was just checked out
 * from the commit being released, so `.passport.json` is there — that is where
 * the manifest's repository key is read from. A test that creates an empty
 * `releaseRoot` and materialises straight into it is skipping the checkout, so it
 * writes the one file the checkout would have brought. Calling it out with a name
 * rather than an inline `writeFile` keeps the reason attached to the act.
 */
export const FIXTURE_REPOSITORY_ID = 'owner/release-fixture';
export async function prepareDeclaredReleaseRoot(releaseRoot: string): Promise<void> {
  await mkdir(releaseRoot, { recursive: true });
  await writeFile(
    path.join(releaseRoot, '.passport.json'),
    `${JSON.stringify({ schemaVersion: 1, identity: { repositoryId: FIXTURE_REPOSITORY_ID } }, null, 2)}\n`,
  );
}
