import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { commit, git } from '../../../../test/fixtures/git.ts';
import { createSystemdSupervisorWithHandoff } from '../src/adapters/systemd.ts';
import type { SystemdTargetBindingHandoff } from '../src/adapters/systemd-runtime.ts';
import { createSwitchTargetBindingHandoff } from '../src/adapters/systemd-switch-handoff.ts';
import type { DeclaredBootProbe } from '../src/contract/boot-probe.ts';
import type { ProductionRuntimeManifestDeclaration } from '../src/contract/runtime-manifest.ts';
import type { SystemdManagedPolicy } from '../src/contract/systemd-policy.ts';
import { createReleaseLayout, getActiveReleaseSha } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { RUNTIME_MANIFEST_RELATIVE_PATH } from '../src/engine/owned-release-paths.ts';
import { runRelease } from '../src/engine/release.ts';
import {
  assertProductionRuntimeManifestForActivation,
  readProductionRuntimeManifest,
} from '../src/runtime/manifest.ts';
import {
  digestRuntimeManifestSource,
  readActiveRuntimeManifestSet,
} from '../src/runtime/manifest-registry.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { HandoffSystemdDriver } from './fixtures/systemd-handoff-fixture.ts';
import { switchInMemory } from './fixtures/traffic-switch-in-memory.ts';
import {
  createReleaseFixture,
  FIXTURE_REPOSITORY_ID,
  writeFixturePassport,
} from './project-fixture.ts';

const productionPolicy: ProductionRuntimeManifestDeclaration['policy'] = {
  mode: 'production',
  dev: false,
  watch: false,
  hmr: false,
  build: false,
  typecheck: false,
};

const managedPolicy: SystemdManagedPolicy = {
  memoryHigh: 'memory-max',
  memorySwap: 'disabled',
  tasksMax: 128,
  oomPolicy: 'stop',
  killMode: 'control-group',
  restart: { condition: 'on-failure', delayMs: 5_000 },
  startLimit: { intervalMs: 10_000, burst: 5 },
};

const LOOPBACK = ['127', '0', '0', '1'].join('.');
const FIXTURE_LAUNCHER = '/opt/fixture/bin/bun';

class FixtureSystemdDriver extends HandoffSystemdDriver {
  override async start(unit: string): Promise<void> {
    await super.start(unit);
    const entry = this.units.get(unit);
    if (!entry) return;
    const releaseRoot = entry.env.DEVKIT_RELEASE_ROOT ?? '';
    entry.executable = FIXTURE_LAUNCHER;
    entry.argv = [FIXTURE_LAUNCHER, path.join(releaseRoot, 'build-output'), '--smol'];
  }
}

function makeProjectVersion(input: {
  base: Awaited<ReturnType<typeof createReleaseFixture>>['project'];
  driver: HandoffSystemdDriver;
  probe: DeclaredBootProbe;
  withRoute: boolean;
  handoff?: SystemdTargetBindingHandoff | null;
  failVerification?: boolean;
}) {
  const supervisor = createSystemdSupervisorWithHandoff(
    {
      driver: input.driver,
      processes: {
        'fixture-api': {
          unit: 'fixture-api.service',
          boot: {
            launcher: FIXTURE_LAUNCHER,
            args: ['--smol'],
            user: 'root',
            group: 'root',
            policy: managedPolicy,
            probe: input.probe,
          },
        },
      },
    },
    input.handoff ?? null,
  );
  const firstProcess = input.base.processes[0];
  if (!firstProcess) throw new Error('fixture missing default process');
  return boundReleaseProject({
    ...input.base,
    retainedReleases: 3,
    runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
    processSupervisor: supervisor,
    observation: { enabled: true, deploymentId: 'primary', environment: 'production' },
    environmentNames: { ports: ['PORT'] },
    probes: [
      {
        id: 'health',
        phase: 'post-activation',
        async verify() {
          if (input.failVerification) throw new Error('injected post-activation failure');
        },
      },
    ],
    ...(input.failVerification
      ? {
          recovery: {
            verificationFailure: {
              withoutDatabaseChanges: 'manual',
              withDatabaseChanges: 'manual',
            },
          },
        }
      : {}),
    processes: [
      {
        ...firstProcess,
        portEnv: ['PORT'],
      },
    ],
    runtimeManifest: {
      policy: productionPolicy,
      targets: [
        {
          kind: 'systemd',
          id: 'api',
          unit: 'fixture-api.service',
          lifecycle: 'continuous',
          criticality: 'critical',
          probes: ['health'],
          resourceBudget: { memoryMb: 512, cpuPercent: 80 },
          operator: { app: 'fixture', process: 'api' },
        },
      ],
      ...(input.withRoute
        ? {
            routes: [
              {
                id: 'web',
                targetId: 'api',
                pathPrefix: '/',
                exposure: 'public',
                tls: { owner: 'none' },
              },
            ],
          }
        : {}),
    },
  });
}

async function seedBuildReadingPort(publisherRoot: string): Promise<void> {
  const buildFile = path.join(publisherRoot, 'scripts/build.ts');
  const current = await readFile(buildFile, 'utf8');
  await writeFile(
    buildFile,
    current.replace(
      "await Bun.write('build-output', 'built');",
      "await Bun.write('build-output', 'const port = process.env.PORT;\\n');",
    ),
  );
}

describe('rollback across runtimeManifest changes between releases', () => {
  test('rolls back to retained release when newer devkit.config.ts added runtimeManifest.routes and changed boot.probe', async () => {
    const fixture = await createReleaseFixture();
    await seedBuildReadingPort(fixture.publisherRoot);
    await writeFixturePassport(fixture.publisherRoot, [], {
      routes: { notApplicable: 'first release declares no routes' },
    });
    await git(fixture.publisherRoot, 'add', '.passport.json', 'scripts/build.ts');
    await commit(fixture.publisherRoot, 'declare port placement without routes');
    await git(fixture.publisherRoot, 'push', 'origin', 'main');
    const sha1 = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');

    const driver = new FixtureSystemdDriver();
    const projectV1 = makeProjectVersion({
      base: fixture.project,
      driver,
      probe: { kind: 'application-state', timeoutMs: 2_000 },
      withRoute: false,
    });

    const nodeStateRoot = path.join(fixture.root, 'node-state');
    const nodeProfileFile = path.join(fixture.root, 'node-profile.json');
    await writeFile(
      nodeProfileFile,
      `${JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'fixture-node',
        environment: 'production',
        stateRoot: nodeStateRoot,
      })}\n`,
    );

    // Release 1 (sha1): routes: [], boot.probe: application-state
    const release1Options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'bootstrap',
      processMode: 'supervisor',
      nodeProfileFile,
      nodeStateRoot,
      sha: sha1,
      project: projectV1,
      plan: {
        ...fixture.options.plan,
        probes: ['health'],
      },
    });
    await runRelease(release1Options);
    const layout1 = createReleaseLayout(release1Options);
    expect(await getActiveReleaseSha(layout1)).toBe(sha1);

    const manifest1Raw = await readFile(
      path.join(layout1.releaseRoot, RUNTIME_MANIFEST_RELATIVE_PATH),
      'utf8',
    );
    const manifest1 = await readProductionRuntimeManifest(layout1);
    expect(manifest1?.routes).toEqual([]);

    // Commit 2 (sha2): newer devkit.config.ts adds runtimeManifest.routes + changes boot.probe to process
    await writeFixturePassport(
      fixture.publisherRoot,
      [
        {
          domain: 'app.example.invalid',
          environment: 'production',
          target: 'api',
          port: 3000,
        },
      ],
      {},
    );
    await writeFile(path.join(fixture.publisherRoot, 'feature.txt'), 'release 2\n');
    await git(fixture.publisherRoot, 'add', '.passport.json', 'feature.txt');
    await commit(fixture.publisherRoot, 'add route and switch probe kind');
    await git(fixture.publisherRoot, 'push', 'origin', 'main');
    const sha2 = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');

    const projectV2 = makeProjectVersion({
      base: fixture.project,
      driver,
      probe: { kind: 'process', timeoutMs: 2_000 },
      withRoute: true,
    });

    // Release 2 (sha2): simulate sha2 active (e.g. settled or unsettled) while rolling back via projectV2
    const release2Options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'auto',
      processMode: 'supervisor',
      nodeProfileFile,
      nodeStateRoot,
      sha: sha2,
      project: projectV2,
      plan: {
        ...fixture.options.plan,
        probes: ['health'],
      },
    });
    await runRelease(release2Options);
    expect(await getActiveReleaseSha(layout1)).toBe(sha2);
    const layout2 = createReleaseLayout(release2Options);
    const manifest2 = await readProductionRuntimeManifest(layout2);
    const route2Upstream = manifest2?.routes[0]?.upstream ?? '';
    const issuedPort = Number(new URL(route2Upstream).port);
    expect(issuedPort).toBeGreaterThan(0);

    // Forward activation check (default 'candidate' mode) MUST still refuse sha1 against projectV2.
    await expect(
      assertProductionRuntimeManifestForActivation({
        layout: layout1,
        project: projectV2,
        repositoryId: FIXTURE_REPOSITORY_ID,
        placements: [
          {
            domain: 'app.example.invalid',
            environment: 'production',
            target: 'api',
            servedPort: issuedPort,
          },
        ],
        notApplicable: {},
        issuedPorts: { PORT: String(issuedPort) },
        previousSha: null,
      }),
    ).rejects.toThrow(
      'Production runtime manifest differs from the exact release declaration',
    );

    // Rollback from sha2 to sha1 using the newer projectV2 config MUST succeed.
    const rollbackOptions = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'rollback',
      processMode: 'supervisor',
      nodeProfileFile,
      nodeStateRoot,
      sha: sha1,
      expectedCurrent: sha2,
      plan: undefined,
      project: projectV2,
    });
    await runRelease(rollbackOptions);

    expect(await getActiveReleaseSha(layout1)).toBe(sha1);
    const activeRegistry = await readActiveRuntimeManifestSet(layout1.runtimeRoot);
    expect(activeRegistry.manifests).toHaveLength(1);
    expect(activeRegistry.manifests[0]?.releaseSha).toBe(sha1);
    expect(activeRegistry.manifests[0]?.manifestSha256).toBe(
      digestRuntimeManifestSource(manifest1Raw),
    );
  });

  test('rolls back an unsettled release through a switch-enabled node when newer config has routes and process probe', async () => {
    const fixture = await createReleaseFixture();
    await seedBuildReadingPort(fixture.publisherRoot);
    await writeFixturePassport(fixture.publisherRoot, [], {
      routes: { notApplicable: 'first release declares no routes' },
    });
    await git(fixture.publisherRoot, 'add', '.passport.json', 'scripts/build.ts');
    await commit(fixture.publisherRoot, 'release 1 without routes');
    await git(fixture.publisherRoot, 'push', 'origin', 'main');
    const sha1 = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');

    const driver = new FixtureSystemdDriver();
    const trafficSwitch = switchInMemory();
    const handoff = createSwitchTargetBindingHandoff({
      client: trafficSwitch.client,
      installedRoutes: async () => [],
      answersThroughSwitch: async () => true,
    }).handoff;
    const nodeStateRoot = path.join(fixture.root, 'node-state');
    const nodeProfileFile = path.join(fixture.root, 'node-profile.json');
    await writeFile(
      nodeProfileFile,
      `${JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'fixture-node',
        environment: 'production',
        stateRoot: nodeStateRoot,
      })}\n`,
    );

    const projectV1 = makeProjectVersion({
      base: fixture.project,
      driver,
      probe: { kind: 'application-state', timeoutMs: 2_000 },
      withRoute: false,
      handoff,
    });
    const release1Options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'bootstrap',
      processMode: 'supervisor',
      nodeProfileFile,
      nodeStateRoot,
      sha: sha1,
      project: projectV1,
      plan: { ...fixture.options.plan, probes: ['health'] },
    });
    await runRelease(release1Options);
    const layout1 = createReleaseLayout(release1Options);
    expect(await getActiveReleaseSha(layout1)).toBe(sha1);

    // Release 2 adds a route + HTTP readiness and fails post-activation verification,
    // leaving current pointing at sha2 while active.json still holds sha1 (unsettled).
    await writeFixturePassport(
      fixture.publisherRoot,
      [
        {
          domain: 'app.example.invalid',
          environment: 'production',
          target: 'api',
          port: 3000,
        },
      ],
      {},
    );
    await writeFile(
      path.join(fixture.publisherRoot, 'feature.txt'),
      'unsettled release 2\n',
    );
    await git(fixture.publisherRoot, 'add', '.passport.json', 'feature.txt');
    await commit(fixture.publisherRoot, 'release 2 adds route and http probe');
    await git(fixture.publisherRoot, 'push', 'origin', 'main');
    const sha2 = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');

    const projectV2 = makeProjectVersion({
      base: fixture.project,
      driver,
      probe: { kind: 'http', url: `http://${LOOPBACK}:41000/health`, timeoutMs: 2_000 },
      withRoute: true,
      handoff,
      failVerification: true,
    });
    await expect(
      runRelease(
        ReleaseOptionsSchema.parse({
          ...fixture.options,
          command: 'auto',
          processMode: 'supervisor',
          nodeProfileFile,
          nodeStateRoot,
          sha: sha2,
          project: projectV2,
          plan: { ...fixture.options.plan, probes: ['health'] },
        }),
      ),
    ).rejects.toThrow('injected post-activation failure');
    expect(await getActiveReleaseSha(layout1)).toBe(sha2);

    // Newer checkout config (v3) keeps routes and switches boot.probe to process.
    const projectV3 = makeProjectVersion({
      base: fixture.project,
      driver,
      probe: { kind: 'process', timeoutMs: 2_000 },
      withRoute: true,
      handoff,
    });
    await runRelease(
      ReleaseOptionsSchema.parse({
        ...fixture.options,
        command: 'rollback',
        processMode: 'supervisor',
        nodeProfileFile,
        nodeStateRoot,
        sha: sha1,
        expectedCurrent: sha2,
        plan: undefined,
        project: projectV3,
      }),
    );
    expect(await getActiveReleaseSha(layout1)).toBe(sha1);
    const activeRegistry = await readActiveRuntimeManifestSet(layout1.runtimeRoot);
    expect(activeRegistry.manifests[0]?.releaseSha).toBe(sha1);
  });

  test('negative controls: rejects tampered unit artifact, corrupt manifest, wrong sha/identity, or metadata digest conflict during rollback', async () => {
    const fixture = await createReleaseFixture();
    await seedBuildReadingPort(fixture.publisherRoot);
    await writeFixturePassport(fixture.publisherRoot, [], {
      routes: { notApplicable: 'first release declares no routes' },
    });
    await git(fixture.publisherRoot, 'add', '.passport.json', 'scripts/build.ts');
    await commit(fixture.publisherRoot, 'seed placement');
    await git(fixture.publisherRoot, 'push', 'origin', 'main');
    const sha1 = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');

    const driver = new FixtureSystemdDriver();
    const projectV1 = makeProjectVersion({
      base: fixture.project,
      driver,
      probe: { kind: 'http', url: `http://${LOOPBACK}:3000/health`, timeoutMs: 1_000 },
      withRoute: false,
    });
    const projectV2 = makeProjectVersion({
      base: fixture.project,
      driver,
      probe: { kind: 'process', timeoutMs: 2_000 },
      withRoute: true,
    });

    const nodeProfileFile = path.join(fixture.root, 'node-profile.json');
    await writeFile(
      nodeProfileFile,
      `${JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'fixture-node',
        environment: 'production',
        stateRoot: path.join(fixture.root, 'node-state'),
      })}\n`,
    );
    const release1Options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'bootstrap',
      processMode: 'supervisor',
      nodeProfileFile,
      sha: sha1,
      project: projectV1,
      plan: { ...fixture.options.plan, probes: ['health'] },
      nodeIssuedPorts: { PORT: '3000' },
    });
    await runRelease(release1Options);
    const layout1 = createReleaseLayout(release1Options);
    const manifestFile = path.join(layout1.releaseRoot, RUNTIME_MANIFEST_RELATIVE_PATH);
    const unitFile = path.join(
      layout1.releaseRoot,
      '.release/systemd/fixture-api.service',
    );
    const originalManifestText = await readFile(manifestFile, 'utf8');
    const originalUnitText = await readFile(unitFile, 'utf8');

    const checkRetained = () =>
      assertProductionRuntimeManifestForActivation({
        layout: layout1,
        project: projectV2,
        repositoryId: FIXTURE_REPOSITORY_ID,
        placements: [],
        notApplicable: {},
        issuedPorts: { PORT: '3000' },
        previousSha: null,
        mode: 'retained',
      });

    // Baseline passes under newer projectV2.
    await expect(checkRetained()).resolves.not.toBeNull();

    // 1. Tampered systemd unit artifact inside retained release is refused.
    await writeFile(unitFile, `${originalUnitText}# tampered\n`);
    await expect(checkRetained()).rejects.toThrow('unit artifact differs');
    await writeFile(unitFile, originalUnitText);

    // 2. Corrupt JSON in runtime-manifest.json is refused.
    await writeFile(manifestFile, '{ broken json');
    await expect(checkRetained()).rejects.toThrow();
    await writeFile(manifestFile, originalManifestText);

    // 3. Tampered releaseSha inside runtime-manifest.json is refused.
    const parsedManifest = JSON.parse(originalManifestText);
    await writeFile(
      manifestFile,
      `${JSON.stringify({ ...parsedManifest, releaseSha: 'f'.repeat(40) }, null, 2)}\n`,
    );
    await expect(checkRetained()).rejects.toThrow('releaseSha differs');
    await writeFile(manifestFile, originalManifestText);

    // 4. Tampered identity inside runtime-manifest.json is refused.
    await writeFile(
      manifestFile,
      `${JSON.stringify(
        {
          ...parsedManifest,
          identity: { ...parsedManifest.identity, projectId: 'other-project' },
        },
        null,
        2,
      )}\n`,
    );
    await expect(checkRetained()).rejects.toThrow('identity differs');
    await writeFile(manifestFile, originalManifestText);

    // 5. Rewritten unit + updated unitFragmentSha256 inside runtime-manifest.json is refused
    // against both active.json manifestSha256 and .release.json supervisorDefinitionSha256.
    const tamperedUnit = `${originalUnitText}# silently-replaced\n`;
    const tamperedSha = createHash('sha256').update(tamperedUnit).digest('hex');
    await writeFile(unitFile, tamperedUnit);
    const rewrittenManifest = structuredClone(parsedManifest);
    rewrittenManifest.targets[0].operator.boot.unitFragmentSha256 = tamperedSha;
    await writeFile(manifestFile, `${JSON.stringify(rewrittenManifest, null, 2)}\n`);
    await expect(checkRetained()).rejects.toThrow(
      'Active runtime manifest digest conflicts with retained artifact',
    );

    // Even when active.json moved on to another release, .release.json supervisorDefinitionSha256 still refuses.
    await mkdir(path.join(layout1.runtimeRoot, 'state/runtime/manifests'), {
      recursive: true,
    });
    await writeFile(
      path.join(layout1.runtimeRoot, 'state/runtime/manifests/active.json'),
      `${JSON.stringify({
        schema: 'active-runtime-manifest-set/v1',
        manifests: [],
        transitions: [],
      })}\n`,
    );
    await expect(checkRetained()).rejects.toThrow(
      'unit digest conflicts with retained release metadata',
    );

    // Restore original files and verify clean pass again.
    await writeFile(unitFile, originalUnitText);
    await writeFile(manifestFile, originalManifestText);
    await expect(checkRetained()).resolves.not.toBeNull();
  });
});
