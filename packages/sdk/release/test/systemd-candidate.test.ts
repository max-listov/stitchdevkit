import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { createSystemdSupervisor } from '../src/adapters/systemd.ts';
import type {
  SystemdSupervisorDriver,
  SystemdUnitInstallCheckpoint,
  SystemdUnitObservation,
} from '../src/adapters/systemd-host-driver.ts';
import type { NodeSocketCapability } from '../src/contract/node-sockets.ts';
import type { SystemdManagedPolicy } from '../src/contract/systemd-policy.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../src/engine/command.ts';
import { RehearsalReceiptSchema } from '../src/engine/evidence-schema.ts';
import { createReleaseLayout, getActiveReleaseSha } from '../src/engine/layout.ts';
import { withResolvedNodeSocketGrants } from '../src/engine/node-sockets.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { cleanupReleases } from '../src/engine/stages/cleanup.ts';
import { prepareRelease } from '../src/engine/stages/prepare.ts';
import { syncSource } from '../src/engine/stages/sync.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

const servers: net.Server[] = [];
const PROCESS_COUNTS: Array<1 | 2> = [1, 2];
const policy = {
  memoryHigh: 'memory-max',
  memorySwap: 'disabled',
  tasksMax: 128,
  oomPolicy: 'stop',
  killMode: 'control-group',
  restart: { condition: 'on-failure', delayMs: 5_000 },
  startLimit: { intervalMs: 10_000, burst: 5 },
} satisfies SystemdManagedPolicy;
const probeUrl = ['http:', '', ['127', '0', '0', '1'].join('.'), 'health'].join('/');

afterEach(async () => {
  for (const server of servers.splice(0)) server.close();
});
const tempRoot = temporaryRoots();

/** A node profile granting one capability, and the socket it points at. */
async function grantingNode(): Promise<{ profileFile: string; socket: string }> {
  const root = await tempRoot('devkit-candidate-node-');
  const socket = path.join(root, 'project-metrics.sock');
  const server = net.createServer();
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  const profileFile = path.join(root, 'apps-profile.json');
  await writeFile(
    profileFile,
    `${JSON.stringify({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'fixture-node',
      environment: 'production',
      stateRoot: path.join(root, 'state'),
      sockets: { 'project-metrics': socket },
    })}\n`,
  );
  return { profileFile, socket };
}

interface ManagedProcess {
  name: string;
  unit: string;
}

class CandidateSystemdDriver implements SystemdSupervisorDriver {
  readonly environments = new Map<string, Readonly<Record<string, string>>>();
  readonly unitDigests = new Map<string, string>();
  readonly observations = new Map<string, SystemdUnitObservation>();
  private nextPid = 100;

  constructor(private readonly processes: ManagedProcess[]) {}

  async observe(unit: string): Promise<SystemdUnitObservation> {
    return (
      this.observations.get(unit) ?? {
        unit,
        state: 'inactive',
        loadState: 'loaded',
        activeState: 'inactive',
        subState: 'dead',
        pid: 0,
        restartCount: 0,
        startedAt: 0,
        startTime: { status: 'unknown', reason: 'not-reported' },
        runtime: null,
      }
    );
  }

  async writeBinding(
    _context: Parameters<SystemdSupervisorDriver['writeBinding']>[0],
    processName: string,
    environment: Readonly<Record<string, string>>,
  ): Promise<void> {
    this.environments.set(processName, environment);
  }

  async installUnit(
    _context: Parameters<NonNullable<SystemdSupervisorDriver['installUnit']>>[0],
    unit: string,
    expectedSha256: string,
  ): Promise<SystemdUnitInstallCheckpoint> {
    this.unitDigests.set(unit, expectedSha256);
    return { unit, previousContents: null, wasEnabled: false };
  }

  async restoreUnit(checkpoint: SystemdUnitInstallCheckpoint): Promise<void> {
    this.unitDigests.delete(checkpoint.unit);
  }

  async restart(unit: string): Promise<void> {
    const matched = this.processes.find((candidate) => candidate.unit === unit);
    if (!matched) throw new Error(`Unknown fixture unit: ${unit}`);
    const environment = this.environments.get(matched.name);
    const releaseRoot = environment?.DEVKIT_RELEASE_ROOT;
    if (!environment || !releaseRoot) {
      throw new Error(`Missing fixture binding: ${matched.name}`);
    }
    const definitionSha256 = this.unitDigests.get(unit);
    const startedAt = Date.now();
    this.observations.set(unit, {
      unit,
      state: 'active',
      loadState: 'loaded',
      activeState: 'active',
      subState: 'running',
      pid: this.nextPid++,
      restartCount: 0,
      startedAt,
      startTime: {
        status: 'known',
        value: startedAt,
        domain: 'monotonic',
        unit: 'microseconds',
        bootId: '22222222-2222-4222-8222-222222222222',
      },
      ...(definitionSha256 ? { definitionSha256 } : {}),
      runtime: {
        environment,
        cwd: releaseRoot,
        argv: ['/usr/bin/bun', path.join(releaseRoot, 'build-output')],
        executable: '/usr/bin/bun',
      },
    });
  }

  async stop(unit: string): Promise<void> {
    this.observations.delete(unit);
  }
}

async function managedCandidate(
  processCount: 1 | 2,
  node: { nodeSockets: NodeSocketCapability[]; profileFile: string } | null = null,
) {
  const fixture = await createReleaseFixture();
  await writeFile(path.join(fixture.publisherRoot, 'next.txt'), 'next release\n');
  await runStageCommand({
    command: 'git',
    args: ['add', 'next.txt'],
    cwd: fixture.publisherRoot,
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  await runStageCommand({
    command: 'git',
    args: ['commit', '-m', 'next release'],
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
  const targetSha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
  const processes: ManagedProcess[] = Array.from({ length: processCount }, (_, index) => {
    const suffix = index === 0 ? 'api' : 'worker';
    return { name: `fixture-${suffix}`, unit: `fixture-${suffix}.service` };
  });
  const driver = new CandidateSystemdDriver(processes);
  const supervisor = createSystemdSupervisor({
    processes: Object.fromEntries(
      processes.map((process) => [
        process.name,
        {
          unit: process.unit,
          boot: {
            launcher: '/usr/bin/bun',
            args: [],
            user: 'fixture',
            group: 'fixture',
            policy,
            ...(node ? { nodeSockets: node.nodeSockets } : {}),
            probe: { url: probeUrl, timeoutMs: 1_000 },
          },
        },
      ]),
    ),
    driver,
    stabilityWindowMs: 0,
  });
  const project = boundReleaseProject({
    ...fixture.project,
    /* Merged streams: the signal lives in the field that names the file. */
    runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
    processSupervisor: supervisor,
    observation: { enabled: true, deploymentId: 'primary', environment: 'production' },
    processes: processes.map((process) => ({
      name: process.name,
      cwd: '.',
      executable: 'build-output',
      outputs: ['build-output'],
      runtimeStatePaths: [],
      stateRootEnv: ['RUNTIME_DATA_ROOT'],
      logs: {
        out: `runtime/${process.name}/out.log`,
        error: `runtime/${process.name}/error.log`,
        combined: `runtime/${process.name}/combined.log`,
      },
    })),
    probes: [{ id: 'health', phase: 'post-activation', async verify() {} }],
    runtimeManifest: {
      policy: {
        mode: 'production',
        dev: false,
        watch: false,
        hmr: false,
        build: false,
        typecheck: false,
      },
      targets: processes.map((process) => ({
        id: process.name,
        kind: 'systemd',
        unit: process.unit,
        lifecycle: 'continuous',
        criticality: 'critical',
        probes: ['health'],
        resourceBudget: { memoryMb: 256, cpuPercent: 50 },
        operator: {
          app: 'fixture',
          process: process.name,
        },
      })),
      routes: [],
    },
  });
  const plan = {
    ...fixture.options.plan,
    processes: processes.map((process) => process.name),
    processOutputs: Object.fromEntries(
      processes.map((process) => [process.name, ['build-output']]),
    ),
    probes: ['health'],
  };
  const rehearsal = ReleaseOptionsSchema.parse({
    ...fixture.options,
    sha: targetSha,
    project,
    plan,
    processMode: 'supervisor',
    command: 'rehearse',
    ...(node ? { nodeProfileFile: node.profileFile } : {}),
  });
  const layout = createReleaseLayout(rehearsal);
  const previousSha = fixture.sha;
  const previousRoot = path.join(layout.releasesRoot, previousSha);
  await mkdir(previousRoot, { recursive: true });
  await symlink(path.relative(layout.runtimeRoot, previousRoot), layout.currentLink);
  await runRelease(rehearsal);
  const receipt = RehearsalReceiptSchema.parse(
    JSON.parse(await readFile(layout.rehearsalReceiptPath, 'utf8')),
  );
  const deploy = ReleaseOptionsSchema.parse({
    ...rehearsal,
    command: 'deploy',
    candidateDigest: receipt.candidateDigest,
  });
  return { deploy, fixture, layout, processes, targetSha };
}

describe('managed systemd candidate ownership', () => {
  /**
   * The executor case, end to end, because that is the one that failed.
   *
   * A capability resolves on the machine the release runs on, and it used to
   * travel from there as an argument through prepare, activation, verification
   * and publication. Two of those legs dropped it, and dropping it produced the
   * refusal that says the node offers no such socket — so an application whose
   * declaration and whose node were both correct could not activate, and every
   * piece of evidence pointed at the node profile. The grant now lives on the
   * project, and this proves it arrives everywhere the release renders a unit:
   * rehearse materializes it, deploy activates against it, verification
   * publishes it.
   */
  test('a granted node socket survives rehearse, deploy and verification', async () => {
    const node = await grantingNode();
    const candidate = await managedCandidate(1, {
      nodeSockets: ['project-metrics'],
      profileFile: node.profileFile,
    });
    await runRelease(candidate.deploy);

    expect(await getActiveReleaseSha(candidate.layout)).toBe(candidate.targetSha);
    const releaseRoot = path.join(candidate.layout.releasesRoot, candidate.targetSha);
    const unit = await readFile(
      path.join(releaseRoot, '.release/systemd/fixture-api.service'),
      'utf8',
    );
    /* Beside the state root, never instead of it: the grant adds one path. */
    expect(unit).not.toContain(`ReadWritePaths=${node.socket}`);
    expect(unit).toContain(`ReadWritePaths=${candidate.layout.stateRoot}`);
    const manifest = JSON.parse(
      await readFile(path.join(releaseRoot, '.release/runtime-manifest.json'), 'utf8'),
    );
    /*
     * Recorded under a name that cannot be mistaken for the declaration's. The
     * declaration holds capability names and the manifest holds resolved paths;
     * one name over both shapes is how a reader looks up a path in a map keyed
     * by capability, finds nothing, and reports the capability as unavailable.
     */
    expect(manifest.targets[0].operator.boot.nodeSocketPaths).toEqual([node.socket]);
  });

  /**
   * A retry after the declaration was corrected.
   *
   * Reuse means the build is done, and it used to mean the binding was never
   * derived again — so the candidate kept the manifest of the declaration it
   * was first prepared under, activation compared the corrected declaration
   * against that manifest, refused, and the only way out was to delete the
   * release root by hand. The failure the consumer reported is the loop, not
   * the first refusal.
   */
  test('a reused candidate re-derives its manifest from the current declaration', async () => {
    const node = await grantingNode();
    const candidate = await managedCandidate(1, {
      nodeSockets: ['project-metrics'],
      profileFile: node.profileFile,
    });
    const withGrant = ReleaseOptionsSchema.parse({
      ...candidate.deploy,
      project: await withResolvedNodeSocketGrants(
        candidate.deploy.project,
        node.profileFile,
      ),
    });
    await prepareRelease(withGrant);
    const manifestFile = path.join(
      candidate.layout.releasesRoot,
      candidate.targetSha,
      '.release/runtime-manifest.json',
    );
    expect(
      JSON.parse(await readFile(manifestFile, 'utf8')).targets[0].operator.boot
        .nodeSocketPaths,
    ).toEqual([node.socket]);

    /* The same release root, prepared again from a declaration without it. */
    const withoutGrant = ReleaseOptionsSchema.parse({
      ...candidate.deploy,
      project: {
        ...candidate.deploy.project,
        /* Merged streams: the signal lives in the field that names the file. */
        runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
        processSupervisor: createSystemdSupervisor({
          processes: {
            'fixture-api': {
              unit: 'fixture-api.service',
              boot: {
                launcher: '/usr/bin/bun',
                args: [],
                user: 'fixture',
                group: 'fixture',
                policy,
                probe: { url: probeUrl, timeoutMs: 1_000 },
              },
            },
          },
          driver: new CandidateSystemdDriver([
            { name: 'fixture-api', unit: 'fixture-api.service' },
          ]),
          stabilityWindowMs: 0,
        }),
      },
    });
    await prepareRelease(withoutGrant);

    expect(
      JSON.parse(await readFile(manifestFile, 'utf8')).targets[0].operator.boot
        .nodeSocketPaths,
    ).toBeUndefined();
  });

  for (const processCount of PROCESS_COUNTS) {
    test(`admits ${processCount} exact declared unit artifact(s) through deploy`, async () => {
      const candidate = await managedCandidate(processCount);
      await runRelease(candidate.deploy);
      expect(await getActiveReleaseSha(candidate.layout)).toBe(candidate.targetSha);
    });
  }

  test('rejects an undeclared sibling unit', async () => {
    const candidate = await managedCandidate(1);
    await writeFile(
      path.join(candidate.layout.releaseRoot, '.release/systemd/undeclared.service'),
      '[Service]\n',
    );
    await expect(runRelease(candidate.deploy)).rejects.toThrow(
      'Prepared candidate worktree changed after rehearsal',
    );
  });

  test('rejects changed declared unit bytes', async () => {
    const candidate = await managedCandidate(1);
    const artifact = path.join(
      candidate.layout.releaseRoot,
      '.release/systemd',
      candidate.processes[0]?.unit ?? 'missing.service',
    );
    await writeFile(artifact, `${await readFile(artifact, 'utf8')}# tampered\n`);
    await expect(runRelease(candidate.deploy)).rejects.toThrow(
      'Revision-bound systemd unit digest mismatch',
    );
  });

  test('rejects a declared unit symlink to external bytes', async () => {
    const candidate = await managedCandidate(1);
    const artifact = path.join(
      candidate.layout.releaseRoot,
      '.release/systemd',
      candidate.processes[0]?.unit ?? 'missing.service',
    );
    const external = path.join(candidate.fixture.root, 'external.service');
    await writeFile(external, await readFile(artifact));
    await rm(artifact);
    await symlink(external, artifact);
    await expect(runRelease(candidate.deploy)).rejects.toThrow(
      'Revision-bound systemd unit is not a regular file',
    );
  });

  test('removes an eligible registered worktree with declared managed artifacts through Git', async () => {
    const candidate = await managedCandidate(1);
    const eligibleRoot = candidate.layout.releaseRoot;
    await writeFile(path.join(candidate.fixture.publisherRoot, 'newer.txt'), 'newer\n');
    await runStageCommand({
      command: 'git',
      args: ['add', 'newer.txt'],
      cwd: candidate.fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await runStageCommand({
      command: 'git',
      args: ['commit', '-m', 'newer release'],
      cwd: candidate.fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await runStageCommand({
      command: 'git',
      args: ['push', 'origin', 'main'],
      cwd: candidate.fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    const newer = ReleaseOptionsSchema.parse({
      ...candidate.deploy,
      command: 'auto',
      candidateDigest: undefined,
      sha: await git(candidate.fixture.publisherRoot, 'rev-parse', 'HEAD'),
    });
    await syncSource(newer);
    await prepareRelease(newer);
    await rm(candidate.layout.currentLink);
    const report = await cleanupReleases(newer);
    expect(report.candidates).toContainEqual(
      expect.objectContaining({
        sha: candidate.targetSha,
        classification: 'registered-clean',
        strategy: 'git-worktree-remove',
        outcome: 'removed',
      }),
    );
    expect(await Bun.file(eligibleRoot).exists()).toBeFalse();
    const inventory = git(
      candidate.fixture.repositoryRoot,
      'worktree',
      'list',
      '--porcelain',
    );
    expect(await inventory).not.toContain(eligibleRoot);
  });
});
