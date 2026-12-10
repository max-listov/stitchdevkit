import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import type {
  ReleaseProcessSupervisor,
  ReleaseRouteUpstreams,
} from '../src/contract/adapters.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../src/engine/command.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { readReleaseMetadata } from '../src/engine/metadata.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { activateRelease } from '../src/engine/stages/activate.ts';
import { prepareRelease } from '../src/engine/stages/prepare.ts';
import { syncSource } from '../src/engine/stages/sync.ts';
import { ComponentReleasePlanSchema } from '../src/plan/component-plan-contract.ts';
import type {
  ReleaseProcessAction,
  ReleaseProcessBinding,
  ReleaseProcessSnapshot,
} from '../src/process/process-binding.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture, type ReleaseFixture } from './project-fixture.ts';

const LOOPBACK = '127.0.0.1';

/**
 * A stand-in for the program the node runs, not for the driver that runs it.
 *
 * The driver is the code under test here: it renders bytes, fences the tree it
 * does not own, tests, reloads, and — this is the half that did not exist —
 * records what it replaced. What nginx itself does with a valid file is not
 * this repository's claim to make, so the external program is a script that
 * answers `-T`, `-t` and `-s reload` and nothing more.
 */
async function fakeNginx(root: string): Promise<string> {
  const executable = path.join(root, 'nginx-stub');
  await writeFile(
    executable,
    [
      '#!/bin/sh',
      'case "$1" in',
      '  -T) echo "# configuration file /etc/nginx/nginx.conf:";',
      '      echo "server { listen 8080; }"; exit 0;;',
      /* A machine where the config stops passing its own test mid-transaction. */
      `  -t) if [ -f "${path.join(root, 'nginx-refuses')}" ]; then`,
      '        echo "nginx: [emerg] the tree no longer parses"; exit 1;',
      '      fi; exit 0;;',
      '  -s) exit 0;;',
      'esac',
      'exit 1',
      '',
    ].join('\n'),
  );
  await chmod(executable, 0o755);
  return executable;
}

async function nodeProfile(input: {
  root: string;
  includeRoot: string;
  executable: string;
}): Promise<string> {
  const profileFile = path.join(input.root, 'apps-profile.json');
  await writeFile(
    profileFile,
    `${JSON.stringify({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'route-fixture',
      environment: 'production',
      stateRoot: path.join(input.root, 'state'),
      routes: {
        includeRoot: input.includeRoot,
        exposureAddresses: { public: '0.0.0.0' },
        credentialRoots: [],
        executable: input.executable,
        domainPolicies: [
          {
            identity: {
              schemaVersion: 1,
              projectId: 'fixture',
              deploymentId: 'primary',
              environment: 'production',
            },
            domains: ['shop.example.invalid'],
          },
        ],
      },
    })}\n`,
  );
  return profileFile;
}

/** One more revision on the fixture's branch, so two releases can exist at once. */
/** The name this fixture's one role answers on, as its passport states it; the node issues the port. */
const placedOn = () => ({
  domain: 'shop.example.invalid',
  environment: 'production',
  target: 'api',
});
/*
 * A candidate that routes elsewhere is one the node issued another port: the stages run without
 * admission, so the issued port is handed to them, as admission hands it.
 */
const CANDIDATE_PORT = 41_001;

async function commitRevision(fixture: ReleaseFixture, message: string): Promise<string> {
  await writeFile(
    path.join(fixture.publisherRoot, `${message.replace(/\W+/g, '-')}.txt`),
    `${message}\n`,
  );
  await runStageCommand({
    command: 'git',
    args: ['add', '.'],
    cwd: fixture.publisherRoot,
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  await runStageCommand({
    command: 'git',
    args: ['commit', '-m', message],
    cwd: fixture.publisherRoot,
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  await runStageCommand({
    command: 'git',
    args: ['push', 'origin', 'main'],
    cwd: fixture.publisherRoot,
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  return git(fixture.publisherRoot, 'rev-parse', 'HEAD');
}

function snapshotOf(binding: ReleaseProcessBinding, sequence: number) {
  return {
    pid: sequence,
    restartCount: sequence,
    startedAt: sequence,
    status: 'online',
    cwd: binding.releaseRoot,
    executable: path.join(binding.releaseRoot, 'build-output'),
    releaseSha: binding.sha,
    releaseRoot: binding.releaseRoot,
    definitionCanonical: true,
  } satisfies ReleaseProcessSnapshot;
}

/** One process, supervised by a fixture, so this file argues about routes only. */
function routeSupervisor(state: {
  snapshots: Record<string, ReleaseProcessSnapshot>;
}): ReleaseProcessSupervisor {
  let sequence = 100;
  return {
    id: 'systemd',
    runtimeBindings: {
      kind: 'systemd',
      processes: { api: { unit: 'api.service' } },
    },
    capabilities: { targetBindingHandoff: true },
    async inspect() {
      return state.snapshots;
    },
    async plan(_context, input) {
      const current = state.snapshots.api;
      const target = input.bindings.api;
      return {
        api: !current
          ? { action: 'reconcile', reason: 'unregistered' }
          : current.releaseSha !== target?.sha
            ? { action: 'reconcile', reason: 'target-binding-change' }
            : { action: 'reload', reason: 'same-target-refresh' },
      };
    },
    async activate(_context, input) {
      const binding = input.bindings.api;
      if (!binding) throw new Error('fixture binding is missing');
      sequence += 1;
      const actions: Record<string, ReleaseProcessAction> = {
        api: input.actions.api ?? 'reconcile',
      };
      state.snapshots = { api: snapshotOf(binding, sequence) };
      if (!input.sameRelease) await input.switchCurrent();
      return { actions, after: state.snapshots, observation: 'complete' };
    },
    async assertHealthy() {},
    async routeUpstreams() {
      return supervisorUpstreams;
    },
  };
}

/** Where the fixture's supervisor sends its routes itself; none unless a test says so. */
let supervisorUpstreams: ReleaseRouteUpstreams | null = null;

function projectWithRoute(fixture: ReleaseFixture) {
  return boundReleaseProject({
    ...fixture.project,
    observation: { enabled: true, deploymentId: 'primary', environment: 'production' },
    processSupervisor: routeSupervisor(supervisorState),
    environmentNames: { ports: ['FIXTURE_PORT'] },
    processes: [
      {
        name: 'api',
        cwd: '.',
        executable: 'build-output',
        /* `port-reader.js` is the fixture's output that reads the port it is issued. */
        outputs: ['build-output', 'port-reader.js'],
        stateRootEnv: [],
        /* The name the node fills with the port it issues this role; the route points there. */
        portEnv: ['FIXTURE_PORT'],
        logs: {
          out: 'logs/api-out.log',
          error: 'logs/api-error.log',
          combined: 'logs/api-combined.log',
        },
      },
    ],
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
          kind: 'systemd',
          id: 'api',
          unit: 'api.service',
          lifecycle: 'continuous',
          criticality: 'critical',
          probes: [],
          resourceBudget: { memoryMb: 128, cpuPercent: 25 },
        },
      ],
      /*
       * The role, and only the role. Which name answers is the passport's to say, and
       * on which port the node's: the fragment follows the document and the issued
       * port rather than an argument passed to the release.
       */
      routes: [{ id: 'api', targetId: 'api' }],
    },
  });
}

let supervisorState: { snapshots: Record<string, ReleaseProcessSnapshot> } = {
  snapshots: {},
};

/**
 * The route half of the release transaction, unwound.
 *
 * The forward order was already right — processes first, route second, which
 * closes the window where a route points at the new revision while the process
 * is still the old one. The reverse order did not exist. Route installation was
 * guarded by `!automaticRecovery`, and automatic recovery is exactly the caller
 * that passes it, so a failed verification returned the processes to the
 * previous revision and left the nginx fragment as the failed candidate had
 * written it.
 *
 * From outside that reads as a successful rollback: the previous SHA is active,
 * the processes are alive, and traffic goes to a dead revision.
 */
describe('a rollback puts back the route it replaced', () => {
  async function stage() {
    const fixture = await createReleaseFixture({
      retainedReleases: 3,
      sites: [placedOn()],
    });
    supervisorState = { snapshots: {} };
    const nodeRoot = path.join(fixture.root, 'node');
    const includeRoot = path.join(nodeRoot, 'nginx');
    await mkdir(includeRoot, { recursive: true });
    const profileFile = await nodeProfile({
      root: nodeRoot,
      includeRoot,
      executable: await fakeNginx(nodeRoot),
    });
    return { fixture, includeRoot, profileFile };
  }

  async function activateAt(input: {
    fixture: ReleaseFixture;
    profileFile: string;
    sha?: string;
    port?: number;
    recovery?: boolean;
    expectedCurrent?: string;
  }) {
    const options = ReleaseOptionsSchema.parse({
      ...input.fixture.options,
      ...(input.sha ? { sha: input.sha } : {}),
      command: input.recovery ? 'rollback' : 'bootstrap',
      project: projectWithRoute(input.fixture),
      processMode: 'supervisor',
      nodeProfileFile: input.profileFile,
      /* The stages run without admission, so the port the node issued the role is handed in. */
      nodeIssuedPorts: { FIXTURE_PORT: String(input.port ?? 41_000) },
      ...(input.expectedCurrent ? { expectedCurrent: input.expectedCurrent } : {}),
      plan: ComponentReleasePlanSchema.parse({
        schemaVersion: 5,
        kind: 'full',
        reason: 'route fixture activation',
        changedPaths: ['package.json'],
        adoptionPaths: [],
        controlPlanePaths: [],
        components: ['fixture'],
        gates: ['fixture-gate'],
        builds: ['fixture-build'],
        outputs: ['build-output', 'port-reader.js'],
        reusedOutputs: [],
        processes: ['api'],
        processOutputs: { api: ['build-output', 'port-reader.js'] },
        probes: [],
        databaseImpact: false,
      }),
    });
    if (!input.recovery) {
      await syncSource(options);
      await prepareRelease(options);
    }
    await activateRelease(
      options,
      {},
      input.recovery ? { automaticRecovery: true } : undefined,
    );
    return options;
  }

  async function onlyFragment(includeRoot: string): Promise<string> {
    const entries = await readdir(includeRoot);
    const file = entries[0];
    if (!file) throw new Error('the node installed no fragment');
    return await readFile(path.join(includeRoot, file), 'utf8');
  }

  test('a route the supervisor moves through the switch is installed to the switch, once its process runs', async () => {
    const { fixture, includeRoot, profileFile } = await stage();
    supervisorUpstreams = { listen: `${LOOPBACK}:39281`, routes: ['api'] };
    try {
      await activateAt({ fixture, profileFile });
    } finally {
      supervisorUpstreams = null;
    }
    const fragment = await onlyFragment(includeRoot);
    expect(fragment).toContain(`proxy_pass http://${LOOPBACK}:39281`);
    expect(fragment).not.toContain(`${LOOPBACK}:41000`);
  }, 180_000);

  test('the candidate records the bytes it replaced, and recovery restores them', async () => {
    const { fixture, includeRoot, profileFile } = await stage();

    /* The release that is serving, and the fragment it published. */
    const first = await activateAt({ fixture, profileFile });
    const serving = await onlyFragment(includeRoot);
    expect(serving).toContain(`${LOOPBACK}:41000`);
    /* Nothing was there before it, and that absence is what it recorded. */
    expect(
      (await readReleaseMetadata(createReleaseLayout(first))).routeCheckpoints,
    ).toMatchObject([
      {
        file: expect.stringContaining(includeRoot),
        previousContents: null,
        registry: { previousRoutes: [] },
      },
    ]);
    expect(supervisorState.snapshots.api?.releaseSha).toBe(first.sha);
  }, 180_000);

  test('a candidate route is undone byte for byte when recovery activates the previous release', async () => {
    const { fixture, includeRoot, profileFile } = await stage();

    /* The serving release, and the exact bytes an operator's traffic follows. */
    const serving = await activateAt({ fixture, profileFile });
    const beforeCandidate = await onlyFragment(includeRoot);
    expect(beforeCandidate).toContain(`${LOOPBACK}:41000`);

    /* A candidate that routes somewhere else, then fails its verification. */
    const candidateSha = await commitRevision(fixture, 'candidate revision');
    const candidate = await activateAt({
      fixture,
      sha: candidateSha,
      profileFile,
      port: CANDIDATE_PORT,
    });
    expect(await onlyFragment(includeRoot)).toContain(`${LOOPBACK}:${CANDIDATE_PORT}`);
    /* What the candidate replaced is on disk, because the call that undoes it is
     * a different call: activation fails, and only what was written survives. */
    expect(
      (await readReleaseMetadata(createReleaseLayout(candidate))).routeCheckpoints?.[0]
        ?.previousContents,
    ).toBe(beforeCandidate);

    /*
     * The engine's own recovery: activate the previous release with the flag
     * `runRelease` passes. This is the branch that used to skip routing
     * entirely, leaving the candidate's fragment in place under a rolled-back
     * process.
     */
    await activateAt({
      fixture,
      profileFile,
      recovery: true,
      expectedCurrent: candidateSha,
    });

    expect(await onlyFragment(includeRoot)).toBe(beforeCandidate);
    expect(await onlyFragment(includeRoot)).not.toContain(
      `${LOOPBACK}:${CANDIDATE_PORT}`,
    );
    /* And the processes came back with it: one transaction, not two halves. */
    expect(supervisorState.snapshots.api?.releaseSha).toBe(serving.sha);
  }, 180_000);

  /**
   * The restore is verified, not merely performed.
   *
   * Putting bytes back and reloading without asking whether the tree still
   * parses would hand nginx a configuration nobody checked, at the exact moment
   * the release is already going wrong. A rollback that leaves the tree
   * unloadable is worse than the failure it was undoing.
   */
  test('a restore that leaves the tree unparseable refuses instead of reloading', async () => {
    const { fixture, includeRoot, profileFile } = await stage();
    await activateAt({ fixture, profileFile });
    const candidateSha = await commitRevision(fixture, 'candidate revision');
    await activateAt({
      fixture,
      sha: candidateSha,
      profileFile,
      port: CANDIDATE_PORT,
    });

    /* From here on the machine's nginx refuses everything it is given. */
    await writeFile(path.join(path.dirname(profileFile), 'nginx-refuses'), '');

    await expect(
      activateAt({
        fixture,
        profileFile,
        recovery: true,
        expectedCurrent: candidateSha,
      }),
    ).rejects.toThrow(/deployment-route-restore-unverifiable/);
    /* And no reload was published on top of a tree that does not parse. */
    expect(await onlyFragment(includeRoot)).toContain(`${LOOPBACK}:41000`);
  }, 180_000);

  /**
   * A candidate whose metadata is gone takes the whole rollback down, rather
   * than letting it report success with the failed candidate's fragment still
   * installed. Activation reads that metadata for its process evidence before
   * it reaches the route, so the two facts fail together — which is why the
   * checkpoint is taken from that same read instead of a second one.
   */
  test('an unreadable candidate fails the rollback instead of quietly routing nowhere', async () => {
    const { fixture, includeRoot, profileFile } = await stage();
    await activateAt({ fixture, profileFile });
    const candidateSha = await commitRevision(fixture, 'candidate revision');
    const candidate = await activateAt({
      fixture,
      sha: candidateSha,
      profileFile,
      port: CANDIDATE_PORT,
    });
    await rm(createReleaseLayout(candidate).metadataPath);

    await expect(
      activateAt({
        fixture,
        profileFile,
        recovery: true,
        expectedCurrent: candidateSha,
      }),
    ).rejects.toThrow();
    /* Nothing was quietly put back: the fragment is still the candidate's. */
    expect(await onlyFragment(includeRoot)).toContain(`${LOOPBACK}:${CANDIDATE_PORT}`);
  }, 180_000);

  test('a candidate that never routed leaves nothing to undo, which is a state', async () => {
    const fixture = await createReleaseFixture({
      retainedReleases: 3,
      sites: [placedOn()],
    });
    supervisorState = { snapshots: {} };
    const nodeRoot = path.join(fixture.root, 'node');
    await mkdir(nodeRoot, { recursive: true });
    /* A node that declares no include root owns no part of the nginx tree. */
    const profileFile = path.join(nodeRoot, 'apps-profile.json');
    await writeFile(
      profileFile,
      `${JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'route-fixture',
        environment: 'production',
        stateRoot: path.join(nodeRoot, 'state'),
      })}\n`,
    );

    const options = await activateAt({ fixture, profileFile });
    expect(
      (await readReleaseMetadata(createReleaseLayout(options))).routeCheckpoints,
    ).toEqual([]);
  }, 180_000);
});
