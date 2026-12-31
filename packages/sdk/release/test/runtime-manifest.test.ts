import { describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from 'stitchdevkit';
import { git } from '../../../../test/fixtures/git.ts';
import { createSystemdSupervisor } from '../src/adapters/systemd.ts';
import { ActiveRuntimeManifestSetSchema } from '../src/contract/active-runtime-manifest.ts';
import {
  type ProductionRuntimeManifestDeclaration,
  ProductionRuntimeManifestDeclarationSchema,
  ProductionRuntimeManifestSchema,
} from '../src/contract/runtime-manifest.ts';
import {
  type SystemdManagedPolicy,
  SystemdManagedPolicySchema,
} from '../src/contract/systemd-policy.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../src/engine/command.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { cleanupReleases } from '../src/engine/stages/cleanup.ts';
import { bindPreparedRelease } from '../src/engine/stages/prepare-binding.ts';
import {
  readHostAppsCatalog,
  registerHostAppsDeployment,
} from '../src/host-apps/catalog.ts';
import {
  ActiveRuntimeManifestInventoryReadInputSchema,
  ActiveRuntimeManifestInventoryReadResultSchema,
  createActiveRuntimeManifestInventoryReader,
} from '../src/read-only/active-runtime-manifest-inventory.ts';
import { runReleaseEngineCli } from '../src/runner/runner.ts';
import {
  assertProductionRuntimeManifestForActivation,
  readProductionRuntimeManifest,
} from '../src/runtime/manifest.ts';
import { materializeProductionRuntimeManifest } from '../src/runtime/manifest-build.ts';
import { publishActiveRuntimeManifest } from '../src/runtime/manifest-publication.ts';
import { readActiveRuntimeManifestSet } from '../src/runtime/manifest-registry.ts';
import { createRevisionBoundSystemdUnits } from '../src/supervisor/systemd-boot-binding.ts';
import {
  verifyRevisionBoundSystemdUnits,
  verifySystemdUnitArtifact,
} from '../src/supervisor/systemd-unit-artifact.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import {
  createReleaseFixture,
  FIXTURE_REPOSITORY_ID,
  prepareDeclaredReleaseRoot,
} from './project-fixture.ts';
import { manifestReleaseFixture } from './runtime-manifest-fixture.ts';

const productionPolicy: ProductionRuntimeManifestDeclaration['policy'] = {
  mode: 'production',
  dev: false,
  watch: false,
  hmr: false,
  build: false,
  typecheck: false,
};

const managedPolicy = {
  memoryHigh: 'memory-max',
  memorySwap: 'disabled',
  tasksMax: 128,
  oomPolicy: 'stop',
  killMode: 'control-group',
  restart: { condition: 'on-failure', delayMs: 5_000 },
  startLimit: { intervalMs: 10_000, burst: 5 },
} satisfies SystemdManagedPolicy;

describe('production runtime manifest', () => {
  /**
   * A release that cannot say which repository it came out of is refused by name,
   * and the refusal happens on the engine's own path.
   *
   * The narrow read has its own tests; what this one holds is that the prepare
   * stage actually calls it, over the tree it prepared. The alternative to a
   * refusal was falling back to the deployment identity's `projectId` — the name
   * of the release's project rather than a repository key — and a plausible wrong
   * value is exactly what the consumer's hand-kept dictionaries were.
   */
  test('the prepare stage refuses a release whose checkout declares no repository', async () => {
    const fixture = await manifestReleaseFixture();
    const options = ReleaseOptionsSchema.parse(fixture.options);
    const layout = createReleaseLayout(options);
    /* A prepared release's metadata names its predecessor; binding reads it there. */
    await runRelease(options);
    const metadata = await readFile(layout.metadataPath);
    /* The checkout, minus the one file: the release root holds only its metadata. */
    await rm(layout.releaseRoot, { recursive: true, force: true });
    await mkdir(layout.releaseRoot, { recursive: true });
    await writeFile(layout.metadataPath, metadata);

    const refusal = bindPreparedRelease(options, layout);

    await expect(refusal).rejects.toThrow(/runtime-manifest-repository-undeclared/);
    await expect(refusal).rejects.toThrow(
      path.join(layout.releaseRoot, '.passport.json'),
    );

    /* The control: the same stage over a tree that carries the declaration. */
    await prepareDeclaredReleaseRoot(layout.releaseRoot);
    await bindPreparedRelease(options, layout);
    const manifest = await readProductionRuntimeManifest(layout);

    expect(manifest?.repositoryId).toBe(FIXTURE_REPOSITORY_ID);
  });

  test('materializes derived revision-bound unit evidence and rejects artifact tampering', async () => {
    const fixture = await createReleaseFixture();
    const probeUrl = [
      'http',
      '://',
      ['127', '0', '0', '1'].join('.'),
      ':3000/health',
    ].join('');
    const supervisor = createSystemdSupervisor({
      processes: {
        'fixture-api': {
          unit: 'fixture-api.service',
          boot: {
            launcher: '/opt/fixture/bin/bun',
            args: ['--smol'],
            user: 'root',
            group: 'root',
            policy: managedPolicy,
            probe: { url: probeUrl, timeoutMs: 1_000 },
          },
        },
      },
    });
    const project = boundReleaseProject({
      ...fixture.project,
      /* Merged streams: the signal lives in the field that names the file. */
      runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
      processSupervisor: supervisor,
      observation: { enabled: true, deploymentId: 'primary', environment: 'production' },
      hostApps: { enabled: true },
      probes: [{ id: 'health', phase: 'post-activation', async verify() {} }],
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
            operator: {
              app: 'fixture',
              process: 'api',
            },
          },
        ],
      },
    });
    const options = ReleaseOptionsSchema.parse({ ...fixture.options, project });
    const layout = createReleaseLayout(options);
    await prepareDeclaredReleaseRoot(layout.releaseRoot);
    const manifest = await materializeProductionRuntimeManifest({
      issuedPorts: undefined,
      placements: [],
      notApplicable: {},
      layout,
      project,
      repositoryId: FIXTURE_REPOSITORY_ID,
      previousSha: null,
    });
    const target = manifest?.targets[0];
    if (target?.kind !== 'systemd' || !target.operator?.boot) {
      throw new Error('Derived boot evidence is missing');
    }
    const artifact = path.join(
      layout.releaseRoot,
      '.release/systemd/fixture-api.service',
    );
    const unit = await readFile(artifact, 'utf8');
    expect(unit).toContain(`WorkingDirectory=${layout.releaseRoot}`);
    expect(unit).toContain(
      `ExecStart=@"${layout.releaseRoot}/.release/systemd/process-names/fixture-api" "/opt/fixture/bin/bun" "${layout.releaseRoot}/build-output" "--smol"`,
    );
    expect(unit).toContain('MemoryHigh=512M');
    expect(unit).toContain('MemoryMax=512M');
    expect(unit).toContain('MemorySwapMax=0');
    expect(unit).toContain('TasksMax=128');
    expect(unit).toContain('OOMPolicy=stop');
    expect(unit).toContain('KillMode=control-group');
    expect(unit).toContain('Restart=on-failure');
    expect(unit).toContain('RestartSec=5000ms');
    expect(unit).toContain('TimeoutStopSec=30000ms');
    expect(createHash('sha256').update(unit).digest('hex')).toBe(
      target.operator.boot.unitFragmentSha256,
    );
    expect(target.operator.boot.environmentFile).toBe(
      'runtime/systemd/fixture-api.environment',
    );
    expect(target.operator.boot.policy).toEqual(managedPolicy);
    expect(target.operator.boot.stopTimeoutMs).toBe(30_000);
    const nextRevision = createRevisionBoundSystemdUnits({
      issuedPorts: undefined,
      project,
      releaseSha: 'b'.repeat(40),
    })[0];
    expect(nextRevision?.sha256).not.toBe(target.operator.boot.unitFragmentSha256);
    expect(nextRevision?.contents).toContain('MemorySwapMax=0');
    await assertProductionRuntimeManifestForActivation({
      issuedPorts: undefined,
      placements: [],
      notApplicable: {},
      layout,
      project,
      repositoryId: FIXTURE_REPOSITORY_ID,
      previousSha: null,
    });
    await writeFile(artifact, `${unit}# tampered\n`);
    await expect(
      assertProductionRuntimeManifestForActivation({
        issuedPorts: undefined,
        placements: [],
        notApplicable: {},
        layout,
        project,
        repositoryId: FIXTURE_REPOSITORY_ID,
        previousSha: null,
      }),
    ).rejects.toThrow('unit artifact differs');
    await rm(fixture.root, { recursive: true, force: true });
  });

  test('renders path directives with systemd grammar and parser-verifies exact bytes', async () => {
    const fixture = await createReleaseFixture();
    const runtimeRoot = path.join(fixture.root, 'runtime with spaces');
    const environmentFile = path.join(fixture.root, 'environment with spaces');
    const supervisor = createSystemdSupervisor({
      processes: {
        'fixture-api': {
          unit: 'fixture-api.service',
          boot: {
            launcher: process.execPath,
            args: ['argument with spaces', '$literal', '%literal'],
            user: 'root',
            group: 'root',
            probe: {
              url: ['http:', '', ['127', '0', '0', '1'].join('.'), 'health'].join('/'),
              timeoutMs: 1_000,
            },
          },
        },
      },
    });
    const project = boundReleaseProject({
      ...fixture.project,
      runtimeRoot,
      environmentFile,
      /* Merged streams: the signal lives in the field that names the file. */
      runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
      processSupervisor: supervisor,
      observation: { enabled: true, deploymentId: 'primary', environment: 'production' },
      probes: [{ id: 'health', phase: 'post-activation', async verify() {} }],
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
            resourceBudget: { memoryMb: 128, cpuPercent: 25 },
            operator: {
              app: 'fixture',
              process: 'api',
            },
          },
        ],
      },
    });
    const options = ReleaseOptionsSchema.parse({ ...fixture.options, project });
    const layout = createReleaseLayout(options);
    await prepareDeclaredReleaseRoot(layout.releaseRoot);
    await materializeProductionRuntimeManifest({
      issuedPorts: undefined,
      placements: [],
      notApplicable: {},
      layout,
      project,
      repositoryId: FIXTURE_REPOSITORY_ID,
      previousSha: null,
    });
    const artifact = path.join(
      layout.releaseRoot,
      '.release/systemd/fixture-api.service',
    );
    const bytes = await readFile(artifact, 'utf8');
    expect(bytes).toContain('WorkingDirectory=');
    expect(bytes).toContain('\\x20');
    expect(bytes).not.toContain('WorkingDirectory="');
    await verifyRevisionBoundSystemdUnits({
      issuedPorts: undefined,
      project,
      releaseSha: options.sha,
      releaseRoot: layout.releaseRoot,
    });

    const invalid = path.join(layout.releaseRoot, '.release/systemd/invalid.service');
    const invalidBytes =
      '[Service]\nType=oneshot\nWorkingDirectory="/tmp/example"\nExecStart=/usr/bin/true\n';
    await writeFile(invalid, invalidBytes);
    await expect(
      verifySystemdUnitArtifact({
        artifact: invalid,
        unit: 'invalid.service',
        expectedSha256: createHash('sha256').update(invalidBytes).digest('hex'),
        cwd: layout.releaseRoot,
      }),
    ).rejects.toThrow('parser rejected');
    await rm(fixture.root, { recursive: true, force: true });
  });

  test('rejects raw or unbounded managed systemd policy input', () => {
    expect(() =>
      SystemdManagedPolicySchema.parse({
        ...managedPolicy,
        rawDirective: 'Delegate=yes',
      }),
    ).toThrow();
    expect(() =>
      SystemdManagedPolicySchema.parse({ ...managedPolicy, tasksMax: 0 }),
    ).toThrow();
    expect(() =>
      SystemdManagedPolicySchema.parse({
        ...managedPolicy,
        restart: { condition: 'on-abnormal', delayMs: 5_000 },
      }),
    ).toThrow();
  });

  test('host apps refuses a continuous systemd target without exact boot binding', async () => {
    const fixture = await createReleaseFixture();
    expect(() =>
      boundReleaseProject({
        ...fixture.project,
        observation: {
          enabled: true,
          deploymentId: 'primary',
          environment: 'production',
        },
        hostApps: { enabled: true },
        processSupervisor: {
          ...fixture.project.processSupervisor,
          runtimeBindings: {
            kind: 'systemd',
            processes: {
              'fixture-api': { unit: 'fixture-api.service' },
            },
          },
        },
        probes: [{ id: 'health', phase: 'post-activation', async verify() {} }],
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
              operator: {
                app: 'fixture',
                process: 'api',
              },
            },
          ],
        },
      }),
    ).toThrow('requires exact boot binding');
    await rm(fixture.root, { recursive: true, force: true });
  });

  test('requires stable identity, real process/probe bindings and production policy', async () => {
    const fixture = await createReleaseFixture();
    expect(() =>
      boundReleaseProject({
        ...fixture.project,
        runtimeManifest: {
          policy: productionPolicy,
          targets: [
            {
              kind: 'systemd',
              id: 'api',
              unit: 'missing.service',
              lifecycle: 'continuous',
              criticality: 'critical',
              probes: ['missing'],
              resourceBudget: { memoryMb: 512, cpuPercent: 80 },
            },
          ],
        },
      }),
    ).toThrow('runtime manifest requires an enabled release observation identity');

    expect(() =>
      ProductionRuntimeManifestDeclarationSchema.parse({
        policy: { ...productionPolicy, watch: true },
        targets: [],
      }),
    ).toThrow();
  });

  test('strict schemas reject commands, argv and secrets in desired state', () => {
    const manifest = {
      schema: 'runtime-manifest/v1',
      identity: {
        schemaVersion: 1,
        projectId: 'fixture',
        deploymentId: 'primary',
        environment: 'production',
      },
      releaseSha: '1'.repeat(40),
      rollbackIdentity: null,
      policy: productionPolicy,
      targets: [
        {
          kind: 'docker',
          id: 'worker',
          containerName: 'fixture-worker',
          lifecycle: 'continuous',
          criticality: 'critical',
          probes: ['health'],
          resourceBudget: { memoryMb: 256, cpuPercent: 50 },
          argv: ['restart'],
        },
      ],
      secrets: { token: 'hidden' },
    };
    expect(() => ProductionRuntimeManifestSchema.parse(manifest)).toThrow();
    expect(() =>
      ActiveRuntimeManifestSetSchema.parse({
        schema: 'active-runtime-manifest-set/v1',
        manifests: [],
        restartCommand: 'systemctl restart all',
      }),
    ).toThrow();
  });

  /*
   * The catalog is an index derived from accepted releases, and it can be lost on its own.
   * Publishing a release the registry already accepted returned before the catalog was
   * written, so a rebuild had no way to bring the row back short of a hand-edited owner
   * update.
   */
  test('publishing an accepted release again brings back its lost catalog row and nothing else', async () => {
    const base = await manifestReleaseFixture();
    const baseBindings = base.project.processSupervisor.runtimeBindings;
    const project = boundReleaseProject({
      ...base.project,
      processSupervisor: {
        ...base.project.processSupervisor,
        ...(baseBindings?.kind === 'systemd'
          ? {
              runtimeBindings: {
                ...baseBindings,
                processes: {},
              },
            }
          : {}),
      },
      hostApps: { enabled: true },
      runtimeManifest: {
        policy: productionPolicy,
        targets: (base.project.runtimeManifest?.targets ?? []).filter(
          (target) => target.kind === 'systemd' && target.lifecycle === 'scheduled',
        ),
      },
    });
    const options = ReleaseOptionsSchema.parse({ ...base.options, project });
    const layout = createReleaseLayout(options);
    await prepareDeclaredReleaseRoot(layout.releaseRoot);
    await materializeProductionRuntimeManifest({
      issuedPorts: undefined,
      placements: [],
      notApplicable: {},
      layout,
      project,
      repositoryId: FIXTURE_REPOSITORY_ID,
      previousSha: null,
    });
    await Bun.write(
      layout.metadataPath,
      JSON.stringify({
        sha: base.sha,
        subject: 'catalog rebuild fixture',
        runtime: { name: 'bun', version: Bun.version, lockfileSha256: '0'.repeat(64) },
        preparedAt: '2026-10-13T00:00:00.000Z',
        previousSha: null,
        activatedAt: '2026-10-13T00:00:00.000Z',
        logOffsets: {},
        preflightProbes: {},
        gateEvidence: {
          mode: 'executed',
          reason: 'fixture gates executed',
          gates: ['g'],
        },
      }),
    );
    const nodeStateRoot = path.join(base.root, 'node-state');
    await mkdir(nodeStateRoot, { recursive: true });
    const catalogFile = path.join(nodeStateRoot, 'catalog.json');
    /* Somebody else's row in the same catalog, which the rebuild must not touch. */
    const foreign = ProductionRuntimeManifestSchema.parse({
      ...(await readProductionRuntimeManifest(layout)),
      identity: {
        schemaVersion: 1,
        projectId: 'other',
        deploymentId: 'primary',
        environment: 'production',
      },
      repositoryId: 'example/other',
      targets: [
        {
          kind: 'systemd',
          id: 'worker',
          unit: 'other-worker.service',
          lifecycle: 'scheduled',
          criticality: 'critical',
          probes: [],
          resourceBudget: { memoryMb: 64, cpuPercent: 10 },
        },
      ],
      routes: [],
    });
    await registerHostAppsDeployment({
      catalogFile,
      runtimeRoot: path.join(base.root, 'other-runtime'),
      manifest: foreign,
      registeredAt: '2026-10-13T00:00:00.000Z',
    });
    const publish = (expectedActiveReleaseSha: string | null) =>
      publishActiveRuntimeManifest({
        issuedPorts: undefined,
        placements: [],
        notApplicable: {},
        repositoryId: FIXTURE_REPOSITORY_ID,
        layout,
        project,
        expectedActiveReleaseSha,
        activatedAt: '2026-10-13T00:00:00.000Z',
        nodeStateRoot,
      });
    await publish(null);
    const published = await readHostAppsCatalog(catalogFile);
    const ours = published.deployments.find((row) => row.identity.projectId !== 'other');
    const theirs = published.deployments.find(
      (row) => row.identity.projectId === 'other',
    );
    if (!ours || !theirs) throw new Error('both rows were expected after publication');

    await Bun.write(catalogFile, JSON.stringify({ ...published, deployments: [theirs] }));
    await publish(base.sha);

    const rebuilt = await readHostAppsCatalog(catalogFile);
    const back = rebuilt.deployments.find((row) => row.identity.projectId !== 'other');
    expect(back).toMatchObject({
      releaseSha: ours.releaseSha,
      repositoryId: ours.repositoryId,
      targets: ours.targets,
      ownedSystemdTargets: ours.ownedSystemdTargets,
      runtimeRoot: ours.runtimeRoot,
    });
    expect(rebuilt.deployments.find((row) => row.identity.projectId === 'other')).toEqual(
      theirs,
    );
    /* A row that is already there is not rewritten by another publication of the same release. */
    await publish(base.sha);
    expect((await readHostAppsCatalog(catalogFile)).revision).toBe(rebuilt.revision);
  });

  test('publishes only an exact immutable manifest and atomically follows rollback', async () => {
    const fixture = await manifestReleaseFixture();
    const shaA = fixture.sha;
    const shaB = 'b'.repeat(40);
    const shaFailed = 'f'.repeat(40);

    const optionsA = ReleaseOptionsSchema.parse({ ...fixture.options, sha: shaA });
    const optionsB = ReleaseOptionsSchema.parse({ ...fixture.options, sha: shaB });
    const failedOptions = ReleaseOptionsSchema.parse({
      ...fixture.options,
      sha: shaFailed,
    });
    const layoutA = createReleaseLayout(optionsA);
    const layoutB = createReleaseLayout(optionsB);
    const failedLayout = createReleaseLayout(failedOptions);
    await Promise.all(
      [layoutA, layoutB, failedLayout].map((layout) =>
        prepareDeclaredReleaseRoot(layout.releaseRoot),
      ),
    );
    await materializeProductionRuntimeManifest({
      issuedPorts: undefined,
      placements: [],
      notApplicable: {},
      layout: layoutA,
      project: fixture.project,
      repositoryId: FIXTURE_REPOSITORY_ID,
      previousSha: null,
    });
    await materializeProductionRuntimeManifest({
      issuedPorts: undefined,
      placements: [],
      notApplicable: {},
      layout: layoutB,
      project: fixture.project,
      repositoryId: FIXTURE_REPOSITORY_ID,
      previousSha: shaA,
    });
    await materializeProductionRuntimeManifest({
      issuedPorts: undefined,
      placements: [],
      notApplicable: {},
      layout: failedLayout,
      project: fixture.project,
      repositoryId: FIXTURE_REPOSITORY_ID,
      previousSha: shaB,
    });
    const writeMetadata = async (
      layout: typeof layoutA,
      sha: string,
      previousSha: string | null,
    ) =>
      Bun.write(
        layout.metadataPath,
        JSON.stringify({
          sha,
          subject: 'runtime manifest fixture',
          runtime: {
            name: 'bun',
            version: Bun.version,
            lockfileSha256: '0'.repeat(64),
          },
          preparedAt: '2026-08-22T11:00:00.000Z',
          previousSha,
          activatedAt: '2026-08-22T12:00:00.000Z',
          logOffsets: {},
          preflightProbes: {},
          gateEvidence: {
            mode: 'executed',
            reason: 'fixture gates executed',
            gates: ['fixture-gate'],
          },
        }),
      );
    await writeMetadata(layoutA, shaA, null);
    await writeMetadata(layoutB, shaB, shaA);

    await publishActiveRuntimeManifest({
      issuedPorts: undefined,
      placements: [],
      notApplicable: {},
      repositoryId: FIXTURE_REPOSITORY_ID,
      layout: layoutB,
      project: fixture.project,
      /* Nothing has been published for this deployment yet. */
      expectedActiveReleaseSha: null,
      activatedAt: '2026-08-22T12:00:00.000Z',
    });
    expect(
      (await readActiveRuntimeManifestSet(fixture.runtimeRoot)).manifests[0]?.releaseSha,
    ).toBe(shaB);

    // Materializing a failed/inactive candidate never mutates desired state.
    expect(
      (await readActiveRuntimeManifestSet(fixture.runtimeRoot)).manifests[0]?.releaseSha,
    ).not.toBe(shaFailed);

    await publishActiveRuntimeManifest({
      issuedPorts: undefined,
      placements: [],
      notApplicable: {},
      repositoryId: FIXTURE_REPOSITORY_ID,
      layout: layoutA,
      project: fixture.project,
      expectedActiveReleaseSha: shaB,
      activatedAt: '2026-08-22T12:01:00.000Z',
    });
    expect(
      (await readActiveRuntimeManifestSet(fixture.runtimeRoot)).manifests[0]?.releaseSha,
    ).toBe(shaA);

    const manifestFile = Bun.file(
      `${layoutA.releaseRoot}/.release/runtime-manifest.json`,
    );
    const tampered = await manifestFile.json();
    tampered.targets[0].unit = 'path-derived.service';
    tampered.rollbackIdentity = { releaseSha: shaB };
    await Bun.write(manifestFile, `${JSON.stringify(tampered)}\n`);
    await expect(
      assertProductionRuntimeManifestForActivation({
        issuedPorts: undefined,
        placements: [],
        notApplicable: {},
        layout: layoutA,
        project: fixture.project,
        repositoryId: FIXTURE_REPOSITORY_ID,
        previousSha: null,
      }),
    ).rejects.toThrow('differs from the exact release declaration');
  });

  test('engine publishes desired state only after successful runtime verification', async () => {
    const verified = await manifestReleaseFixture();
    await runRelease(verified.options);
    expect(
      (await readActiveRuntimeManifestSet(verified.runtimeRoot)).manifests[0]?.releaseSha,
    ).toBe(verified.sha);

    const failed = await manifestReleaseFixture(async () => {
      throw new Error('fixture runtime is unhealthy');
    });
    await expect(runRelease(failed.options)).rejects.toThrow(
      'fixture runtime is unhealthy',
    );
    expect((await readActiveRuntimeManifestSet(failed.runtimeRoot)).manifests).toEqual(
      [],
    );
  });

  test('reads a revisioned complete active inventory without caller-selected paths', async () => {
    const fixture = await manifestReleaseFixture();
    const reader = createActiveRuntimeManifestInventoryReader({
      runtimeRoot: fixture.runtimeRoot,
    });
    const empty = await reader();
    expect(empty.status).toBe('ok');
    if (empty.status !== 'ok') throw new Error('Empty inventory is unavailable');
    expect(empty.deployments).toEqual([]);
    expect(empty.revisionSha256).toMatch(/^[0-9a-f]{64}$/);

    await runRelease(fixture.options);
    const inventory = await reader();
    expect(inventory.status).toBe('ok');
    if (inventory.status !== 'ok') throw new Error('Active inventory is unavailable');
    expect(inventory.deployments).toHaveLength(1);
    expect(inventory.deployments[0]?.manifest.targets).toMatchObject(
      fixture.project.runtimeManifest?.targets ?? [],
    );
    expect(
      inventory.deployments[0]?.manifest.targets.map((target) => target.kind),
    ).toEqual(['systemd', 'systemd', 'docker']);
    expect(inventory.sourceBytes).toBeGreaterThan(0);
    const revisionPayload = {
      schema: inventory.schema,
      deployments: inventory.deployments,
      transitions: inventory.transitions,
    };
    expect(inventory.revisionSha256).toBe(
      createHash('sha256').update(canonicalJson(revisionPayload)).digest('hex'),
    );
    const repeated = await reader();
    expect(repeated.status === 'ok' ? repeated.revisionSha256 : null).toBe(
      inventory.revisionSha256,
    );
    const registryPath = `${fixture.runtimeRoot}/state/runtime/manifests/active.json`;
    const lockPath = `${fixture.runtimeRoot}/state/runtime/manifests/.registry.lock`;
    const lockBefore = await stat(lockPath);
    const parallel = await Promise.all(Array.from({ length: 32 }, () => reader()));
    expect(
      parallel.every(
        (result) =>
          result.status === 'ok' && result.revisionSha256 === inventory.revisionSha256,
      ),
    ).toBe(true);
    expect((await stat(lockPath)).mtimeMs).toBe(lockBefore.mtimeMs);

    const activeRegistry = await readFile(registryPath, 'utf8');
    const emptyRegistry = `${JSON.stringify({
      schema: 'active-runtime-manifest-set/v1',
      manifests: [],
      transitions: [],
    })}\n`;
    let publish = true;
    const writer = (async () => {
      for (let index = 0; index < 100; index += 1) {
        const temporary = `${registryPath}.concurrent`;
        await writeFile(temporary, index % 2 === 0 ? emptyRegistry : activeRegistry);
        await rename(temporary, registryPath);
        // sleeps: yields between registry swaps while the reader runs.
        await Bun.sleep(0);
      }
      publish = false;
    })();
    const concurrent = [];
    while (publish) concurrent.push(await reader());
    await writer;
    expect(
      concurrent.every((result) => ['ok', 'registry-changed'].includes(result.status)),
    ).toBe(true);
    await writeFile(registryPath, activeRegistry);

    const layout = createReleaseLayout(fixture.options);
    const manifestPath = `${layout.releaseRoot}/.release/runtime-manifest.json`;
    const changedManifest = ProductionRuntimeManifestSchema.parse(
      JSON.parse(await Bun.file(manifestPath).text()),
    );
    const firstTarget = changedManifest.targets[0];
    if (!firstTarget || firstTarget.kind === 'static')
      throw new Error('Fixture target is missing');
    firstTarget.resourceBudget.memoryMb += 1;
    const changedDigest = createHash('sha256')
      .update(canonicalJson(changedManifest))
      .digest('hex');
    await Bun.write(manifestPath, `${JSON.stringify(changedManifest)}\n`);
    const changedRegistry = ActiveRuntimeManifestSetSchema.parse(
      JSON.parse(await Bun.file(registryPath).text()),
    );
    const activeEntry = changedRegistry.manifests[0];
    if (!activeEntry) throw new Error('Fixture active entry is missing');
    activeEntry.manifestSha256 = changedDigest;
    await Bun.write(registryPath, `${JSON.stringify(changedRegistry)}\n`);
    const changedInventory = await reader();
    expect(changedInventory.status).toBe('ok');
    if (changedInventory.status !== 'ok') {
      throw new Error('Changed inventory is unavailable');
    }
    expect(changedInventory.revisionSha256).not.toBe(inventory.revisionSha256);

    expect(() =>
      ActiveRuntimeManifestInventoryReadInputSchema.parse({
        path: '/production/runtime/manifests/active.json',
      }),
    ).toThrow();
    expect(() =>
      ActiveRuntimeManifestInventoryReadInputSchema.parse({
        runtimeRoot: fixture.runtimeRoot,
      }),
    ).toThrow();
    expect(() =>
      ActiveRuntimeManifestInventoryReadInputSchema.parse({ command: 'cat active.json' }),
    ).toThrow();
    await expect(
      runReleaseEngineCli(fixture.project, fixture.publisherRoot, [
        'active-runtime-manifest-read',
        '--path',
        '/tmp/manifest.json',
      ]),
    ).rejects.toThrow('accepts only --max-bytes');
    const log = spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await runReleaseEngineCli(fixture.project, fixture.publisherRoot, [
        'active-runtime-manifest-read',
      ]);
      const output = log.mock.calls.at(-1)?.[0];
      if (typeof output !== 'string')
        throw new Error('Runner inventory output is missing');
      expect(
        ActiveRuntimeManifestInventoryReadResultSchema.parse(JSON.parse(output)),
      ).toMatchObject({
        status: 'ok',
        revisionSha256: changedInventory.revisionSha256,
      });
    } finally {
      log.mockRestore();
    }
  });

  test('fails closed with bounded typed inventory outcomes', async () => {
    const fixture = await manifestReleaseFixture();
    await runRelease(fixture.options);
    const reader = createActiveRuntimeManifestInventoryReader({
      runtimeRoot: fixture.runtimeRoot,
    });
    expect((await reader({ maxBytes: 1_024 })).status).toBe('oversized');

    const layout = createReleaseLayout(fixture.options);
    const manifestPath = `${layout.releaseRoot}/.release/runtime-manifest.json`;
    const manifestBackup = `${manifestPath}.backup`;
    const originalManifest = await Bun.file(manifestPath).text();
    const registryPath = `${fixture.runtimeRoot}/state/runtime/manifests/active.json`;
    const originalRegistry = await Bun.file(registryPath).text();

    await rename(manifestPath, manifestBackup);
    expect((await reader()).status).toBe('missing-artifact');
    await rename(manifestBackup, manifestPath);

    await Bun.write(manifestPath, '{}\n');
    expect((await reader()).status).toBe('invalid-artifact');
    await Bun.write(manifestPath, originalManifest);

    const changedManifest = ProductionRuntimeManifestSchema.parse(
      JSON.parse(originalManifest),
    );
    const changedTarget = changedManifest.targets[0];
    if (changedTarget?.kind !== 'systemd') {
      throw new Error('Fixture systemd target is missing');
    }
    changedTarget.unit = 'tampered-api.service';
    await Bun.write(manifestPath, `${JSON.stringify(changedManifest)}\n`);
    expect((await reader()).status).toBe('digest-mismatch');
    await Bun.write(manifestPath, originalManifest);

    await Bun.write(registryPath, '{broken\n');
    expect((await reader()).status).toBe('corrupt-registry');
    await Bun.write(registryPath, originalRegistry);
    expect((await reader()).status).toBe('ok');
  });

  test('serializes concurrent identities and rejects stale same-identity publication', async () => {
    const fixture = await manifestReleaseFixture();
    const primarySha = '1'.repeat(40);
    const secondarySha = '2'.repeat(40);
    const staleSha = '3'.repeat(40);
    const secondaryProject = boundReleaseProject({
      ...fixture.project,
      observation: {
        enabled: true,
        deploymentId: 'secondary',
        environment: 'production',
      },
    });
    const layouts = [primarySha, secondarySha, staleSha].map((sha) =>
      createReleaseLayout(ReleaseOptionsSchema.parse({ ...fixture.options, sha })),
    );
    const [primaryLayout, secondaryLayout, staleLayout] = layouts;
    if (!primaryLayout || !secondaryLayout || !staleLayout) {
      throw new Error('Concurrent registry fixture layouts are incomplete');
    }
    await Promise.all(
      layouts.map((layout) => prepareDeclaredReleaseRoot(layout.releaseRoot)),
    );
    await materializeProductionRuntimeManifest({
      issuedPorts: undefined,
      placements: [],
      notApplicable: {},
      layout: primaryLayout,
      project: fixture.project,
      repositoryId: FIXTURE_REPOSITORY_ID,
      previousSha: null,
    });
    await materializeProductionRuntimeManifest({
      issuedPorts: undefined,
      placements: [],
      notApplicable: {},
      layout: secondaryLayout,
      project: secondaryProject,
      repositoryId: FIXTURE_REPOSITORY_ID,
      previousSha: null,
    });
    await materializeProductionRuntimeManifest({
      issuedPorts: undefined,
      placements: [],
      notApplicable: {},
      layout: staleLayout,
      project: fixture.project,
      repositoryId: FIXTURE_REPOSITORY_ID,
      previousSha: null,
    });
    await Promise.all(
      layouts.map((layout, index) =>
        Bun.write(
          layout.metadataPath,
          JSON.stringify({
            sha: [primarySha, secondarySha, staleSha][index],
            subject: 'concurrent registry fixture',
            runtime: {
              name: 'bun',
              version: Bun.version,
              lockfileSha256: '0'.repeat(64),
            },
            preparedAt: '2026-08-22T11:00:00.000Z',
            previousSha: null,
            activatedAt: '2026-08-22T12:00:00.000Z',
            logOffsets: {},
            preflightProbes: {},
            gateEvidence: {
              mode: 'executed',
              reason: 'fixture gates executed',
              gates: ['fixture-gate'],
            },
          }),
        ),
      ),
    );

    await Promise.all([
      publishActiveRuntimeManifest({
        issuedPorts: undefined,
        placements: [],
        notApplicable: {},
        repositoryId: FIXTURE_REPOSITORY_ID,
        layout: primaryLayout,
        project: fixture.project,
        expectedActiveReleaseSha: null,
      }),
      publishActiveRuntimeManifest({
        issuedPorts: undefined,
        placements: [],
        notApplicable: {},
        repositoryId: FIXTURE_REPOSITORY_ID,
        layout: secondaryLayout,
        project: secondaryProject,
        expectedActiveReleaseSha: null,
      }),
    ]);
    expect(
      (await readActiveRuntimeManifestSet(fixture.runtimeRoot)).manifests,
    ).toHaveLength(2);
    await expect(
      publishActiveRuntimeManifest({
        issuedPorts: undefined,
        placements: [],
        notApplicable: {},
        repositoryId: FIXTURE_REPOSITORY_ID,
        layout: staleLayout,
        project: fixture.project,
        expectedActiveReleaseSha: null,
      }),
    ).rejects.toThrow('changed concurrently');
  });

  test('cleanup hard-pins active rollback artifact and fails closed on tampering', async () => {
    const fixture = await manifestReleaseFixture();
    const project = boundReleaseProject({ ...fixture.project, retainedReleases: 1 });
    const firstOptions = ReleaseOptionsSchema.parse({ ...fixture.options, project });
    await runRelease(firstOptions);

    await Bun.write(`${fixture.publisherRoot}/second.txt`, 'second\n');
    await runStageCommand({
      command: 'git',
      args: ['add', 'second.txt'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await runStageCommand({
      command: 'git',
      args: ['commit', '-m', 'second release'],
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
    const secondSha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
    const secondOptions = ReleaseOptionsSchema.parse({
      ...firstOptions,
      command: 'auto',
      sha: secondSha,
      transportRunId: 'fixture-run-2',
    });
    await runRelease(secondOptions);
    const report = await cleanupReleases(secondOptions);
    expect(report.candidates).toContainEqual(
      expect.objectContaining({
        sha: fixture.sha,
        classification: 'manifest-rollback',
        outcome: 'retained',
      }),
    );

    /*
     * The registry keeps naming a rollback target after its root is gone —
     * cleanup removes one no rollback can reach. There is nothing left to pin,
     * and refusing on it stopped every later collection on the node.
     */
    const rollbackRoot = createReleaseLayout(firstOptions).releaseRoot;
    const kept = `${rollbackRoot}.kept`;
    await rename(rollbackRoot, kept);
    await expect(cleanupReleases(secondOptions)).resolves.toBeDefined();
    await rename(kept, rollbackRoot);

    const activeLayout = createReleaseLayout(secondOptions);
    const manifestFile = Bun.file(
      `${activeLayout.releaseRoot}/.release/runtime-manifest.json`,
    );
    const manifest = await manifestFile.json();
    manifest.targets[0].processName = 'tampered';
    await Bun.write(manifestFile, JSON.stringify(manifest));
    await expect(cleanupReleases(secondOptions)).rejects.toThrow(
      'Active runtime manifest artifact is invalid',
    );
  });

  test('three successful releases converge to active plus one explicit rollback root', async () => {
    const fixture = await manifestReleaseFixture();
    const project = boundReleaseProject({ ...fixture.project, retainedReleases: 1 });
    const firstOptions = ReleaseOptionsSchema.parse({ ...fixture.options, project });
    await runRelease(firstOptions);

    const nextRelease = async (name: string, run: number) => {
      await Bun.write(`${fixture.publisherRoot}/${name}.txt`, `${name}\n`);
      await runStageCommand({
        command: 'git',
        args: ['add', `${name}.txt`],
        cwd: fixture.publisherRoot,
        descendants: 'terminate-after-leader',
        output: 'operator',
        timeoutMs: STAGE_COMMAND_CEILING_MS,
      });
      await runStageCommand({
        command: 'git',
        args: ['commit', '-m', `${name} release`],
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
      const sha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
      const options = ReleaseOptionsSchema.parse({
        ...firstOptions,
        command: 'auto',
        sha,
        transportRunId: `fixture-run-${run}`,
      });
      await runRelease(options);
      return options;
    };

    const secondOptions = await nextRelease('second', 2);
    const thirdOptions = await nextRelease('third', 3);
    const report = await cleanupReleases(thirdOptions);
    const retainedRoots = (await readdir(createReleaseLayout(thirdOptions).releasesRoot))
      .filter((entry) => /^[0-9a-f]{40}$/.test(entry))
      .sort();

    expect(retainedRoots).toEqual([secondOptions.sha, thirdOptions.sha].sort());
    expect(report.candidates).toContainEqual(
      expect.objectContaining({
        sha: fixture.sha,
        outcome: 'removed',
      }),
    );
    expect(report.candidates).toContainEqual(
      expect.objectContaining({
        sha: secondOptions.sha,
        classification: 'manifest-rollback',
        outcome: 'retained',
      }),
    );
    expect(report.candidates).toContainEqual(
      expect.objectContaining({
        sha: thirdOptions.sha,
        classification: 'active',
        outcome: 'retained',
      }),
    );
  });
});
