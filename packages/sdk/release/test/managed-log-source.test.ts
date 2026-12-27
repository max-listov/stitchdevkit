import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { absentPath } from '../../../../test/fixtures/temp-root.ts';
import { CommandBoundError } from '../../src/command-error.ts';
import { createSystemdSupervisor } from '../src/adapters/systemd.ts';
import {
  createSystemdHostDriver,
  type SystemdSupervisorDriver,
} from '../src/adapters/systemd-host-driver.ts';
import { scanJournalSince } from '../src/adapters/systemd-host-journal.ts';
import { DEFAULT_MANAGED_LOG_LIFECYCLE } from '../src/contract/managed-log-lifecycle.ts';
import { releaseRuntimeRoot } from '../src/contract/project-schema.ts';
import type {
  ProductionRuntimeManifestDeclaration,
  RuntimeOperatorDeclaration,
} from '../src/contract/runtime-manifest.ts';
import type { SystemdManagedPolicy } from '../src/contract/systemd-policy.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import {
  assertNoNewRuntimeErrors,
  captureLogOffsets,
} from '../src/engine/stages/logs.ts';
import {
  createProductionRuntimeManifest,
  materializeProductionRuntimeManifest,
} from '../src/runtime/manifest-build.ts';
import {
  createRevisionBoundSystemdUnits,
  managedLogNamespace,
} from '../src/supervisor/systemd-boot-binding.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import {
  createReleaseFixture,
  FIXTURE_REPOSITORY_ID,
  prepareDeclaredReleaseRoot,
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

const probeUrl = ['http', '://', ['127', '0', '0', '1'].join('.'), ':3000/health'].join(
  '',
);

function managedSupervisor(input?: {
  lifecycle?: boolean;
  driver?: SystemdSupervisorDriver;
}) {
  return createSystemdSupervisor({
    processes: {
      'fixture-api': {
        unit: 'fixture-api.service',
        boot: {
          launcher: '/opt/fixture/bin/bun',
          user: 'fixture',
          group: 'fixture',
          policy: managedPolicy,
          ...(input?.lifecycle ? { logLifecycle: DEFAULT_MANAGED_LOG_LIFECYCLE } : {}),
          probe: { url: probeUrl, timeoutMs: 1_000 },
        },
      },
    },
    ...(input?.driver ? { driver: input.driver } : {}),
  });
}

function managedProject(
  fixture: Awaited<ReturnType<typeof createReleaseFixture>>,
  operator: RuntimeOperatorDeclaration,
  input?: Parameters<typeof managedSupervisor>[0],
) {
  return boundReleaseProject({
    ...fixture.project,
    /*
     * The patterns move with the stream. A managed unit merges stdout and
     * stderr, so the field that names the error log is refused for it and
     * `combinedLog` is where a signal for that file belongs — narrowed to an
     * event rather than a word, because it is now read against every line.
     */
    runtimeErrorSignals: {
      errorLog: [],
      combinedLog: ['\\bReferenceError\\b'],
    },
    processSupervisor: managedSupervisor(input),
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
          operator,
        },
      ],
    },
  });
}

/**
 * The declaration names a source somebody else writes, and the slice believes
 * it.
 *
 * Declared `journal` over a unit appending to a file, `apps logs` returned the
 * four lines systemd logs about a service — started, stopped, CPU consumed —
 * and none of the lines the service itself wrote. Measured on a managed
 * application whose stdout carried ndjson the whole time: the lines existed, the
 * application wrote them, and the node's own surface could not show them. The
 * failure is silent by construction, because a slice reading the wrong source
 * looks exactly like a healthy slice of an application with nothing to say.
 */
async function managedInstallFixture() {
  const fixture = await createReleaseFixture();
  const project = managedProject(
    fixture,
    { app: 'fixture', process: 'api' },
    { lifecycle: true },
  );
  const layout = createReleaseLayout(
    ReleaseOptionsSchema.parse({ ...fixture.options, project }),
  );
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
  const unit = createRevisionBoundSystemdUnits({
    issuedPorts: undefined,
    project,
    releaseSha: fixture.sha,
  })[0];
  if (!unit?.logNamespace) throw new Error('Managed journal namespace is missing');
  const systemdRoot = path.join(fixture.root, 'systemd');
  await mkdir(path.join(systemdRoot, 'system'), { recursive: true });
  const context = {
    project,
    sha: fixture.sha,
    releaseRoot: layout.releaseRoot,
    currentLink: layout.currentLink,
    stateRoot: layout.stateRoot,
  };
  return { fixture, unit, systemdRoot, context };
}

describe('a managed unit and its manifest name one log source', () => {
  test('a lifecycle-bound unit and manifest use one bounded journal namespace', async () => {
    const fixture = await createReleaseFixture();
    const project = managedProject(
      fixture,
      { app: 'fixture', process: 'api' },
      { lifecycle: true },
    );
    const layout = createReleaseLayout(
      ReleaseOptionsSchema.parse({ ...fixture.options, project }),
    );
    await prepareDeclaredReleaseRoot(layout.releaseRoot);

    const unit = createRevisionBoundSystemdUnits({
      issuedPorts: undefined,
      project,
      releaseSha: fixture.sha,
    })[0];
    if (!unit?.logNamespace) throw new Error('Managed journal namespace is missing');
    const manifest = await materializeProductionRuntimeManifest({
      issuedPorts: undefined,
      placements: [],
      notApplicable: {},
      layout,
      project,
      repositoryId: FIXTURE_REPOSITORY_ID,
      previousSha: null,
    });

    expect(unit.logNamespace).toMatch(/^devkit-[a-f0-9]{24}$/);
    expect(unit.contents).toContain(`LogNamespace=${unit.logNamespace}`);
    expect(unit?.contents).toContain('StandardOutput=journal');
    expect(unit?.contents).toContain('StandardError=journal');
    expect(unit?.contents).not.toContain('StandardOutput=append:');
    expect(unit?.logPolicyContents).toContain('SystemMaxUse=268435456');
    expect(unit?.logPolicyContents).toContain('MaxRetentionSec=1209600s');
    expect(unit?.logPolicyContents).toContain('SystemMaxFiles=8');
    expect(
      await Bun.file(
        path.join(layout.releaseRoot, unit?.logPolicyArtifactRelativePath ?? ''),
      ).text(),
    ).toBe(unit?.logPolicyContents ?? '');

    const target = manifest?.targets[0];
    if (target?.kind !== 'systemd') throw new Error('Managed target is missing');
    expect(target.operator?.log).toEqual({
      kind: 'journal',
      namespace: unit.logNamespace,
    });
    expect(target.operator?.boot?.logLifecycle).toMatchObject({
      status: 'ready',
      authority: 'systemd-journal-namespace',
      namespace: unit.logNamespace,
      desired: DEFAULT_MANAGED_LOG_LIFECYCLE,
      effective: DEFAULT_MANAGED_LOG_LIFECYCLE,
      reason: null,
    });
    await rm(fixture.root, { recursive: true, force: true });
  });

  test('the unit sends both streams to the file the manifest declares', async () => {
    const fixture = await createReleaseFixture();
    const project = managedProject(fixture, { app: 'fixture', process: 'api' });

    const unit = createRevisionBoundSystemdUnits({
      issuedPorts: undefined,
      project,
      releaseSha: 'a'.repeat(40),
    })[0];
    const manifest = createProductionRuntimeManifest({
      placements: [],
      notApplicable: {},
      project,
      repositoryId: 'owner/consumer',
      releaseSha: 'a'.repeat(40),
      previousSha: null,
    });

    const combined = path.join(releaseRuntimeRoot(project), 'state/logs/combined.log');
    expect(unit?.contents).toContain(`StandardOutput=append:${combined}`);
    /*
     * Both streams, because a slice that shows an application living and never
     * shows it dying is the same blindness one file further on: the heartbeat
     * is on stdout and the stack trace that ended it is on stderr.
     */
    expect(unit?.contents).toContain(`StandardError=append:${combined}`);
    const target = manifest?.targets[0];
    if (target?.kind !== 'systemd') throw new Error('Managed target is missing');
    expect(target.operator?.log).toEqual({
      kind: 'file',
      relativePath: 'logs/combined.log',
    });
    await rm(fixture.root, { recursive: true, force: true });
  });

  /* Derived rather than declared, so the two cannot be written apart again. */
  test('a declaration that names a different source is refused by name', async () => {
    const fixture = await createReleaseFixture();
    const project = managedProject(fixture, {
      app: 'fixture',
      process: 'api',
      log: { kind: 'journal' },
    });

    expect(() =>
      createProductionRuntimeManifest({
        placements: [],
        notApplicable: {},
        project,
        repositoryId: 'owner/consumer',
        releaseSha: 'a'.repeat(40),
        previousSha: null,
      }),
    ).toThrow(
      'operator-log-source-mismatch: target api declares journal but its unit writes file:logs/combined.log',
    );
    await rm(fixture.root, { recursive: true, force: true });
  });

  /**
   * The engine can derive a source only for a unit it wrote. For any other one
   * the declaration is the whole answer, and an absent answer is refused here
   * rather than delivered later as an empty slice.
   */
  test('a unit this release does not generate must declare its source', async () => {
    const fixture = await createReleaseFixture();
    /* Bound to a unit, but with no boot binding: the engine writes no unit. */
    const project = boundReleaseProject({
      ...fixture.project,
      processSupervisor: createSystemdSupervisor({
        processes: { 'fixture-api': { unit: 'fixture-api.service' } },
      }),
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
            resourceBudget: { memoryMb: 512, cpuPercent: 80 },
            operator: { app: 'fixture', process: 'api' },
          },
        ],
      },
    });

    expect(() =>
      createProductionRuntimeManifest({
        placements: [],
        notApplicable: {},
        project,
        repositoryId: 'owner/consumer',
        releaseSha: 'a'.repeat(40),
        previousSha: null,
      }),
    ).toThrow('operator-log-source-undeclared: target api');
    await rm(fixture.root, { recursive: true, force: true });
  });

  test('the materialized manifest carries the same source as its artifact', async () => {
    const fixture = await createReleaseFixture();
    const project = managedProject(fixture, { app: 'fixture', process: 'api' });
    const layout = createReleaseLayout(
      ReleaseOptionsSchema.parse({ ...fixture.options, project }),
    );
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
    if (target?.kind !== 'systemd') throw new Error('Managed target is missing');
    expect(target.operator?.log).toEqual({
      kind: 'file',
      relativePath: 'logs/combined.log',
    });
    await rm(fixture.root, { recursive: true, force: true });
  });
});

/**
 * The gate that reads a log has to read the log that exists.
 *
 * A managed unit points stderr at the combined file, so error patterns left
 * pointed at `logs/error.log` would be evaluated against a file nothing writes:
 * a consumer's declared error signals would stop matching, every release would
 * pass its log gate, and nothing would say why.
 */
describe('the release error gate reads stderr where the unit puts it', () => {
  test('the host driver installs, reads and restores one exact journal namespace', async () => {
    const fixture = await createReleaseFixture();
    const project = managedProject(
      fixture,
      { app: 'fixture', process: 'api' },
      { lifecycle: true },
    );
    const layout = createReleaseLayout(
      ReleaseOptionsSchema.parse({ ...fixture.options, project }),
    );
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
    const unit = createRevisionBoundSystemdUnits({
      issuedPorts: undefined,
      project,
      releaseSha: fixture.sha,
    })[0];
    if (!unit?.logNamespace) throw new Error('Managed journal namespace is missing');

    const systemdRoot = path.join(fixture.root, 'systemd');
    await mkdir(path.join(systemdRoot, 'system'), { recursive: true });
    const commands: string[] = [];
    let unitEnabled = false;
    const driver = createSystemdHostDriver({
      systemdRoot,
      async run(input) {
        commands.push([input.command, ...input.args].join(' '));
        if (input.args[0] === 'enable') unitEnabled = true;
        if (input.args[0] === 'disable') unitEnabled = false;
      },
      async capture(input) {
        commands.push([input.command, ...input.args].join(' '));
        if (input.args.includes('is-enabled')) {
          return unitEnabled
            ? { exitCode: 0, stdout: 'enabled\n', stderr: '' }
            : { exitCode: 1, stdout: 'disabled\n', stderr: '' };
        }
        /* One page after the release's cursor, then nothing past it. */
        if (/^--(after-)?cursor$/u.test(input.args.at(-2) ?? '')) {
          return input.args.at(-1) === 's=exact-start'
            ? { exitCode: 0, stdout: 'ready\n-- cursor: s=after-ready\n', stderr: '' }
            : { exitCode: 0, stdout: '-- cursor: s=after-ready\n', stderr: '' };
        }
        if (input.args.includes('--show-cursor')) {
          return { exitCode: 0, stdout: '-- cursor: s=exact-start\n', stderr: '' };
        }
        return { exitCode: 0, stdout: 'ready\n', stderr: '' };
      },
    });
    const context = {
      project,
      sha: fixture.sha,
      releaseRoot: layout.releaseRoot,
      currentLink: layout.currentLink,
      stateRoot: layout.stateRoot,
    };
    /* Deferred: the unit is written and nothing reloads until the commit, which reloads once. */
    const deferred = await driver.installUnit?.(context, unit.unit, unit.sha256, {
      commit: 'deferred',
    });
    if (!deferred) throw new Error('Host driver did not install the unit');
    expect(commands.filter((command) => command.endsWith('daemon-reload'))).toEqual([]);
    expect(deferred.enable).toBe(true);
    await driver.commitUnits?.([deferred, deferred]);
    expect(commands.filter((command) => command.endsWith('daemon-reload'))).toHaveLength(
      1,
    );
    expect(commands).toContain(`systemctl enable ${unit.unit}`);
    await driver.restoreUnit?.(deferred);
    commands.length = 0;
    const checkpoint = await driver.installUnit?.(context, unit.unit, unit.sha256);
    if (!checkpoint) throw new Error('Host driver did not install the unit');

    expect(await readFile(path.join(systemdRoot, 'system', unit.unit), 'utf8')).toBe(
      unit.contents,
    );
    expect(
      await readFile(
        path.join(
          systemdRoot,
          `journald@${unit.logNamespace}.conf.d`,
          'stitchdevkit.conf',
        ),
        'utf8',
      ),
    ).toBe(unit.logPolicyContents ?? '');
    await expect(
      driver.captureJournalCursor?.(unit.unit, unit.logNamespace),
    ).resolves.toBe('s=exact-start');
    const pages: string[] = [];
    await driver.scanJournalSince?.(
      unit.unit,
      unit.logNamespace,
      's=exact-start',
      (page) => {
        pages.push(page);
      },
    );
    expect(pages).toEqual(['ready\n']);

    await driver.restoreUnit?.(checkpoint);
    expect(await Bun.file(path.join(systemdRoot, 'system', unit.unit)).exists()).toBe(
      false,
    );
    expect(commands).toContain(
      `systemctl restart systemd-journald@${unit.logNamespace}.service`,
    );
    expect(commands).toContain(`systemctl disable ${unit.unit}`);
    await rm(fixture.root, { recursive: true, force: true });
  });

  /*
   * A rollback installs the retained release's unit while the engine holds the
   * candidate's declaration. Measured on a node: the candidate moved to a
   * managed journal, verification failed, and the rollback refused with
   * "Managed journal policy digest mismatch" — the declaration asked the
   * retained release for a policy it never had, and the service stayed down.
   */
  test('a retained unit installs with its own journal under a candidate that changed it', async () => {
    const fixture = await createReleaseFixture();
    const retained = managedProject(fixture, { app: 'fixture', process: 'api' });
    const candidate = managedProject(
      fixture,
      { app: 'fixture', process: 'api' },
      { lifecycle: true },
    );
    const layout = createReleaseLayout(
      ReleaseOptionsSchema.parse({ ...fixture.options, project: retained }),
    );
    await prepareDeclaredReleaseRoot(layout.releaseRoot);
    await materializeProductionRuntimeManifest({
      issuedPorts: undefined,
      placements: [],
      notApplicable: {},
      layout,
      project: retained,
      repositoryId: FIXTURE_REPOSITORY_ID,
      previousSha: null,
    });
    const unit = createRevisionBoundSystemdUnits({
      issuedPorts: undefined,
      project: retained,
      releaseSha: fixture.sha,
    })[0];
    if (!unit) throw new Error('Retained unit is missing');
    expect(unit.logNamespace).toBeNull();

    const systemdRoot = path.join(fixture.root, 'systemd');
    await mkdir(path.join(systemdRoot, 'system'), { recursive: true });
    const commands: string[] = [];
    const driver = createSystemdHostDriver({
      systemdRoot,
      async run(input) {
        commands.push([input.command, ...input.args].join(' '));
      },
      async capture(input) {
        commands.push([input.command, ...input.args].join(' '));
        return {
          exitCode: input.args.includes('is-enabled') ? 1 : 0,
          stdout: '',
          stderr: '',
        };
      },
    });
    const context = {
      project: candidate,
      sha: fixture.sha,
      releaseRoot: layout.releaseRoot,
      currentLink: layout.currentLink,
      stateRoot: layout.stateRoot,
    };

    const checkpoint = await driver.installUnit?.(context, unit.unit, unit.sha256);
    if (!checkpoint) throw new Error('Host driver did not install the unit');
    expect(await readFile(path.join(systemdRoot, 'system', unit.unit), 'utf8')).toBe(
      unit.contents,
    );
    expect(checkpoint.logNamespace).toBeUndefined();
    expect(commands.some((command) => command.includes('systemd-journald@'))).toBe(false);

    /* Negative control: a unit that names a journal still needs that release's policy. */
    const managed = createRevisionBoundSystemdUnits({
      issuedPorts: undefined,
      project: candidate,
      releaseSha: fixture.sha,
    })[0];
    if (!managed?.logNamespace) throw new Error('Managed journal namespace is missing');
    await writeFile(
      path.join(layout.releaseRoot, '.release/systemd', managed.unit),
      managed.contents,
    );
    await expect(
      driver.installUnit?.(
        { ...context, project: retained },
        managed.unit,
        managed.sha256,
      ),
    ).rejects.toThrow(`Managed journal policy is missing: ${managed.unit}`);
    await rm(fixture.root, { recursive: true, force: true });
  });

  test('a repeated install skips enable and the journal restart only while both would repeat', async () => {
    const { fixture, unit, systemdRoot, context } = await managedInstallFixture();
    const install = async (state: { enabled: string; journal: string }) => {
      const commands: string[] = [];
      const driver = createSystemdHostDriver({
        systemdRoot,
        async run(input) {
          commands.push([input.command, ...input.args].join(' '));
        },
        async capture(input) {
          commands.push([input.command, ...input.args].join(' '));
          if (input.args.includes('is-enabled'))
            return {
              exitCode: state.enabled === 'disabled' ? 1 : 0,
              stdout: `${state.enabled}\n`,
              stderr: '',
            };
          if (input.args.includes('is-active'))
            return {
              exitCode: state.journal === 'active' ? 0 : 3,
              stdout: `${state.journal}\n`,
              stderr: '',
            };
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      });
      const checkpoint = await driver.installUnit?.(context, unit.unit, unit.sha256);
      if (!checkpoint) throw new Error('Host driver did not install the unit');
      return { driver, checkpoint, commands };
    };
    const restart = `systemctl restart systemd-journald@${unit.logNamespace}.service`;
    const enable = `systemctl enable ${unit.unit}`;

    /* First install: nothing there yet, so both happen. */
    const first = await install({ enabled: 'disabled', journal: 'inactive' });
    expect(first.commands).toContain(enable);
    expect(first.commands).toContain(restart);

    /* The same unit and policy, enabled and running: neither is repeated. */
    const repeated = await install({ enabled: 'enabled', journal: 'active' });
    expect(repeated.commands).toContain('systemctl daemon-reload');
    expect(repeated.commands).not.toContain(enable);
    expect(repeated.commands).not.toContain(restart);
    /* Restore still reapplies what the checkpoint recorded. */
    await repeated.driver.restoreUnit?.(repeated.checkpoint);
    expect(repeated.commands).toContain(enable);
    expect(repeated.commands).toContain(restart);

    /* Negative controls: a runtime enablement or a stopped namespace is not trusted. */
    const runtime = await install({ enabled: 'enabled-runtime', journal: 'active' });
    expect(runtime.commands).toContain(enable);
    const stopped = await install({ enabled: 'enabled', journal: 'failed' });
    expect(stopped.commands).toContain(restart);
    await rm(fixture.root, { recursive: true, force: true });
  });

  test('a failed rollback is reported with the install failure it could not undo', async () => {
    const { fixture, unit, systemdRoot, context } = await managedInstallFixture();
    const driverFailing = (reloadsThatFail: number) => {
      let reloads = 0;
      return createSystemdHostDriver({
        systemdRoot,
        async run(input) {
          if (!input.args.includes('daemon-reload')) return;
          reloads += 1;
          if (reloads <= reloadsThatFail) throw new Error(`reload ${reloads} refused`);
        },
        async capture() {
          return { exitCode: 1, stdout: 'disabled\n', stderr: '' };
        },
      });
    };

    /* Negative control: the rollback succeeds, so the install failure alone propagates. */
    const undone = await driverFailing(1)
      .installUnit?.(context, unit.unit, unit.sha256)
      .catch((error: unknown) => error);
    expect(undone).not.toBeInstanceOf(AggregateError);
    if (!(undone instanceof Error)) throw new Error('the install failure was lost');
    expect(undone.message).toBe('reload 1 refused');

    /* The rollback fails too: both failures are reported, the install's first. */
    const stuck = await driverFailing(2)
      .installUnit?.(context, unit.unit, unit.sha256)
      .catch((error: unknown) => error);
    expect(stuck).toBeInstanceOf(AggregateError);
    if (!(stuck instanceof AggregateError)) throw new Error('rollback failure was lost');
    expect(stuck.message).toBe(`systemd-unit-install-rollback-failed: ${unit.unit}`);
    expect(stuck.errors.map((error) => error.message)).toEqual([
      'reload 1 refused',
      'reload 2 refused',
    ]);
    await rm(fixture.root, { recursive: true, force: true });
  });

  test('an empty namespace gets one bounded engine cursor before the application starts', async () => {
    const applicationUnit = 'fixture-api.service';
    const namespace = managedLogNamespace(applicationUnit);
    const bootstrapUnit = `stitchdevkit-journal-bootstrap-${namespace}.service`;
    const commands: string[][] = [];
    let namespaceHasBootstrap = false;
    let bootstrapCount = 0;
    const driver = createSystemdHostDriver({
      async run(input) {
        commands.push([input.command, ...input.args]);
        if (input.command === 'systemd-run') {
          expect(input.args).toEqual([
            '--quiet',
            '--collect',
            '--wait',
            '--property=Type=oneshot',
            `--property=LogNamespace=${namespace}`,
            '--property=StandardOutput=journal',
            '--property=StandardError=journal',
            '--property=SyslogIdentifier=stitchdevkit-journal-bootstrap',
            '--unit',
            bootstrapUnit,
            '/usr/bin/printf',
            '%s\\n',
            'managed journal cursor boundary',
          ]);
          namespaceHasBootstrap = true;
          bootstrapCount += 1;
          return;
        }
        expect(input.command).toBe('journalctl');
        expect(input.args).toEqual([`--namespace=${namespace}`, '--sync']);
      },
      async capture(input) {
        commands.push([input.command, ...input.args]);
        if (/^--(after-)?cursor$/u.test(input.args.at(-2) ?? '')) {
          return input.args.at(-1) === 's=bootstrap'
            ? {
                exitCode: 0,
                stdout: 'application-ready\n-- cursor: s=ready\n',
                stderr: '',
              }
            : { exitCode: 0, stdout: '-- cursor: s=ready\n', stderr: '' };
        }
        const asksForBootstrap = input.args.includes(bootstrapUnit);
        const asksForWholeNamespace = !input.args.includes('--unit');
        if (namespaceHasBootstrap && asksForBootstrap) {
          return { exitCode: 0, stdout: '-- cursor: s=bootstrap\n', stderr: '' };
        }
        if (namespaceHasBootstrap && asksForWholeNamespace) {
          return { exitCode: 0, stdout: '-- cursor: s=namespace-tail\n', stderr: '' };
        }
        expect(asksForWholeNamespace).toBe(true);
        return { exitCode: 0, stdout: '-- No entries --\n', stderr: '' };
      },
    });

    await expect(driver.captureJournalCursor?.(applicationUnit, namespace)).resolves.toBe(
      's=bootstrap',
    );
    const pages: string[] = [];
    await driver.scanJournalSince?.(applicationUnit, namespace, 's=bootstrap', (page) => {
      pages.push(page);
    });
    expect(pages).toEqual(['application-ready\n']);
    await expect(driver.captureJournalCursor?.(applicationUnit, namespace)).resolves.toBe(
      's=namespace-tail',
    );
    expect(bootstrapCount).toBe(1);
    expect(
      commands.every((command) =>
        command
          .filter((argument) => argument.startsWith('--namespace='))
          .every((argument) => argument === `--namespace=${namespace}`),
      ),
    ).toBe(true);
  });

  test('an existing application cursor is reused without a bootstrap record', async () => {
    const runs: string[][] = [];
    const unit = 'fixture-api.service';
    const namespace = managedLogNamespace(unit);
    const driver = createSystemdHostDriver({
      async run(input) {
        runs.push([input.command, ...input.args]);
      },
      async capture(input) {
        expect(input.args).toEqual([
          `--namespace=${namespace}`,
          '--no-pager',
          '--show-cursor',
          '--lines=0',
        ]);
        return { exitCode: 0, stdout: '-- cursor: s=application-tail\n', stderr: '' };
      },
    });

    await expect(driver.captureJournalCursor?.(unit, namespace)).resolves.toBe(
      's=application-tail',
    );
    expect(runs).toEqual([]);
  });

  test('a failed empty-namespace bootstrap remains fail closed', async () => {
    const unit = 'fixture-api.service';
    const driver = createSystemdHostDriver({
      async run() {
        throw new Error('transient unit failed');
      },
      async capture() {
        return { exitCode: 0, stdout: '-- No entries --\n', stderr: '' };
      },
    });

    await expect(
      driver.captureJournalCursor?.(unit, managedLogNamespace(unit)),
    ).rejects.toThrow('transient unit failed');
  });

  test('a namespace not derived from the sealed unit is refused before host access', async () => {
    let touchedHost = false;
    const driver = createSystemdHostDriver({
      async run() {
        touchedHost = true;
      },
      async capture() {
        touchedHost = true;
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });

    await expect(
      driver.captureJournalCursor?.(
        'fixture-api.service',
        managedLogNamespace('other.service'),
      ),
    ).rejects.toThrow('Managed journal namespace does not match its unit');
    expect(touchedHost).toBe(false);
  });

  test('the release window follows the exact journal cursor and still rejects a fatal line', async () => {
    const fixture = await createReleaseFixture();
    const namespaceCursors: string[] = [];
    const driver: SystemdSupervisorDriver = {
      async observe() {
        throw new Error('observe is not used by this gate');
      },
      async writeBinding() {},
      async restart() {},
      async stop() {},
      async captureJournalCursor(_unit, namespace) {
        namespaceCursors.push(namespace);
        return 's=before-release';
      },
      async scanJournalSince(_unit, namespace, cursor, visit) {
        expect(namespace).toBe(namespaceCursors[0] ?? 'missing');
        expect(cursor).toBe('s=before-release');
        visit('heartbeat\nReferenceError: exact release failure\n');
      },
    };
    const project = managedProject(
      fixture,
      { app: 'fixture', process: 'api' },
      { lifecycle: true, driver },
    );
    const stateRoot = path.join(releaseRuntimeRoot(project), 'state');
    const context = {
      project,
      sha: fixture.sha,
      releaseRoot: path.join(releaseRuntimeRoot(project), 'releases', fixture.sha),
      currentLink: path.join(releaseRuntimeRoot(project), 'current'),
      stateRoot,
    };

    const offsets = await captureLogOffsets(project, stateRoot, context);
    expect(offsets['fixture-api']?.journalCursor).toBe('s=before-release');
    await expect(
      assertNoNewRuntimeErrors(project, stateRoot, offsets, context),
    ).rejects.toThrow('New runtime error in fixture-api');
    await rm(fixture.root, { recursive: true, force: true });
  });

  test('a release window larger than one read of the journal is read whole, page by page', async () => {
    /*
     * A journal of 6000 entries of about 1.5 KB, 9 MB after the release's cursor, behind a
     * capture that refuses past 1 MiB the way the host's does. One entry is a line the application
     * wrote that looks like journalctl's cursor line.
     */
    const window = (fatalAt: number | null) =>
      Array.from({ length: 6_000 }, (_, index) =>
        index === fatalAt
          ? 'ReferenceError: deep release failure'
          : index === 10
            ? '-- cursor: s=e0'
            : `{"level":"info","entry":${index},"pad":"${'x'.repeat(1_500)}"}`,
      );
    const journal = (entries: readonly string[], root: string) => {
      const asked: number[] = [];
      const runtime = {
        systemdRoot: absentPath(root, 'systemd'),
        async run() {},
        async capture(input: { args: string[] }) {
          const lines = Number(
            input.args.find((arg) => arg.startsWith('--lines=+'))?.slice(9),
          );
          asked.push(lines);
          const after = input.args.at(-1) ?? '';
          const start = after === 's=before-release' ? 0 : Number(after.slice(3)) + 1;
          if (!Number.isInteger(start)) return { exitCode: 1, stdout: '', stderr: '' };
          const page = entries.slice(start, start + lines);
          const stdout =
            page.length === 0
              ? `-- cursor: ${after}\n`
              : `${page.join('\n')}\n-- cursor: s=e${start + page.length - 1}\n`;
          if (Buffer.byteLength(stdout) > 1_048_576)
            throw new CommandBoundError('output-budget');
          return { exitCode: 0, stdout, stderr: '' };
        },
      };
      return { runtime, asked };
    };
    const verify = async (entries: readonly string[]) => {
      const fixture = await createReleaseFixture();
      const { runtime, asked } = journal(entries, fixture.root);
      const driver: SystemdSupervisorDriver = {
        async observe() {
          throw new Error('observe is not used by this gate');
        },
        async writeBinding() {},
        async restart() {},
        async stop() {},
        async captureJournalCursor() {
          return 's=before-release';
        },
        scanJournalSince: (unit, namespace, cursor, visit) =>
          scanJournalSince(runtime, unit, namespace, cursor, visit),
      };
      const project = managedProject(
        fixture,
        { app: 'fixture', process: 'api' },
        { lifecycle: true, driver },
      );
      const stateRoot = path.join(releaseRuntimeRoot(project), 'state');
      const context = {
        project,
        sha: fixture.sha,
        releaseRoot: path.join(releaseRuntimeRoot(project), 'releases', fixture.sha),
        currentLink: path.join(releaseRuntimeRoot(project), 'current'),
        stateRoot,
      };
      const offsets = await captureLogOffsets(project, stateRoot, context);
      const outcome = await assertNoNewRuntimeErrors(project, stateRoot, offsets, context)
        .then(() => null)
        .catch((error: unknown) => error);
      await rm(fixture.root, { recursive: true, force: true });
      return { outcome, asked };
    };

    const quiet = await verify(window(null));
    expect(quiet.outcome).toBeNull();
    /* A page over the budget is asked again at half its entries, and the window is read to its end. */
    expect(quiet.asked.slice(0, 3)).toEqual([1, 1_000, 500]);
    expect(quiet.asked.length).toBeGreaterThan(12);

    const failing = await verify(window(5_000));
    expect(String(failing.outcome)).toContain('in: ReferenceError: deep release failure');
    /* The reading stops at the page that holds the failure. */
    expect(failing.asked.length).toBeLessThan(quiet.asked.length);
  });

  test('the journal of a unit is read whole by a journalctl older than systemd 254', async () => {
    /*
     * What systemd 252 was measured to answer: with `--unit`, `--after-cursor` passes one entry of the
     * unit for a cursor that is not the unit's own, and a window with nothing in it ends with 1 and
     * without a word.
     */
    const read = async (entries: readonly string[], cursor = 's=other-unit') => {
      const seen: string[] = [];
      await scanJournalSince(
        {
          systemdRoot: absentPath('/tmp', 'systemd'),
          async run() {},
          async capture(input: { args: string[] }) {
            const [flag, at = ''] = input.args.slice(-2);
            if (at === 'junk')
              return {
                exitCode: 1,
                stdout: '',
                stderr: 'Failed to seek to cursor: Invalid argument',
              };
            const own = at === 's=other-unit' ? null : Number(at.slice(3));
            const start =
              own === null
                ? flag === '--cursor'
                  ? 0
                  : 1
                : own + (flag === '--cursor' ? 0 : 1);
            const lines = Number(
              input.args.find((arg) => arg.startsWith('--lines=+'))?.slice(9),
            );
            const page = entries.slice(start, start + lines);
            return page.length === 0
              ? { exitCode: 1, stdout: '', stderr: '' }
              : {
                  exitCode: 0,
                  stdout: `${page.join('\n')}\n-- cursor: s=e${start + page.length - 1}\n`,
                  stderr: '',
                };
          },
        },
        'fixture-api.service',
        managedLogNamespace('fixture-api.service'),
        cursor,
        (page) => {
          seen.push(...page.trimEnd().split('\n'));
          return undefined;
        },
      );
      return seen;
    };
    expect(await read([])).toEqual([]);
    expect(await read(['first'])).toEqual(['first']);
    expect(await read(['first', 'second', 'third'])).toEqual([
      'first',
      'second',
      'third',
    ]);
    /* A cursor that is the unit's own entry was read before the release: it is not new. */
    expect(await read(['old', 'new'], 's=e0')).toEqual(['new']);
    expect(await read(['old'], 's=e0')).toEqual([]);
    await expect(read(['first'], 'junk')).rejects.toThrow(
      'Managed journal cursor was lost: Failed to seek to cursor: Invalid argument',
    );
  });

  test('an error written by a managed unit is still refused', async () => {
    const fixture = await createReleaseFixture();
    const project = managedProject(fixture, { app: 'fixture', process: 'api' });
    const stateRoot = path.join(releaseRuntimeRoot(project), 'state');
    await mkdir(path.join(stateRoot, 'logs'), { recursive: true });
    const combined = path.join(stateRoot, 'logs/combined.log');
    await writeFile(combined, 'earlier line\n');
    const offsets = await captureLogOffsets(project, stateRoot);

    await writeFile(combined, 'earlier line\nReferenceError: x is not defined\n');

    await expect(assertNoNewRuntimeErrors(project, stateRoot, offsets)).rejects.toThrow(
      'New runtime error in fixture-api',
    );
    await rm(fixture.root, { recursive: true, force: true });
  });

  test('an excluded line passes and a real error beside it is still refused', async () => {
    const fixture = await createReleaseFixture();
    const declared = managedProject(fixture, { app: 'fixture', process: 'api' });
    const project = {
      ...declared,
      runtimeErrorSignals: {
        ...declared.runtimeErrorSignals,
        combinedLog: ['\\bError:'],
        combinedLogExclusions: ['Server Reference ID did not match'],
      },
    };
    const stateRoot = path.join(releaseRuntimeRoot(project), 'state');
    await mkdir(path.join(stateRoot, 'logs'), { recursive: true });
    const combined = path.join(stateRoot, 'logs/combined.log');
    await writeFile(combined, '');
    const offsets = await captureLogOffsets(project, stateRoot);
    const scanner = 'Error: The Server Reference ID did not match\n';

    await writeFile(combined, scanner);
    await expect(
      assertNoNewRuntimeErrors(project, stateRoot, offsets),
    ).resolves.toBeUndefined();

    await writeFile(combined, `${scanner}Error: connection lost\n`);
    await expect(assertNoNewRuntimeErrors(project, stateRoot, offsets)).rejects.toThrow(
      'in: Error: connection lost',
    );
    await rm(fixture.root, { recursive: true, force: true });
  });

  /* Only what arrived after the offset, so a previous release's error is not re-run. */
  test('an error already there before the release is not counted twice', async () => {
    const fixture = await createReleaseFixture();
    const project = managedProject(fixture, { app: 'fixture', process: 'api' });
    const stateRoot = path.join(releaseRuntimeRoot(project), 'state');
    await mkdir(path.join(stateRoot, 'logs'), { recursive: true });
    await writeFile(
      path.join(stateRoot, 'logs/combined.log'),
      'ReferenceError: x is not defined\n',
    );
    const offsets = await captureLogOffsets(project, stateRoot);

    await expect(
      assertNoNewRuntimeErrors(project, stateRoot, offsets),
    ).resolves.toBeUndefined();
    await rm(fixture.root, { recursive: true, force: true });
  });
});

describe('a unit file this deployment did not write is never replaced', () => {
  async function install(existingFor: (rendered: string) => string | null) {
    const { fixture, unit, systemdRoot, context } = await managedInstallFixture();
    const destination = path.join(systemdRoot, 'system', unit.unit);
    const existing = existingFor(unit.contents);
    if (existing !== null) await writeFile(destination, existing);
    const commands: string[] = [];
    const driver = createSystemdHostDriver({
      systemdRoot,
      async run(input) {
        commands.push([input.command, ...input.args].join(' '));
      },
      async capture(input) {
        commands.push([input.command, ...input.args].join(' '));
        return {
          exitCode: input.args.includes('is-enabled') ? 1 : 0,
          stdout: '',
          stderr: '',
        };
      },
    });
    const outcome = await driver.installUnit?.(context, unit.unit, unit.sha256).then(
      () => null,
      (error: unknown) => String(error),
    );
    const after = await Bun.file(destination)
      .text()
      .catch(() => null);
    const journalPolicy = await Bun.file(
      path.join(systemdRoot, `journald@${unit.logNamespace}.conf.d`, 'stitchdevkit.conf'),
    ).exists();
    await rm(fixture.root, { recursive: true, force: true });
    return { unit, existing, outcome, after, commands, journalPolicy };
  }

  test('an absent file is a first install', async () => {
    const result = await install(() => null);
    expect(result.outcome).toBeNull();
    expect(result.after).toBe(result.unit.contents);
  });

  test('its own earlier unit with other bytes is replaced', async () => {
    const result = await install((rendered) =>
      rendered.replace(/^Description=.*$/m, 'Description=fixture api (earlier)'),
    );
    expect(result.existing).not.toBe(result.unit.contents);
    expect(result.outcome).toBeNull();
    expect(result.after).toBe(result.unit.contents);
  });

  test('a file it did not write is refused by name before anything is written', async () => {
    const foreign =
      '[Unit]\nDescription=somebody else\n\n[Service]\nExecStart=/usr/bin/true\n';
    const result = await install(() => foreign);
    expect(result.outcome).toContain('systemd-unit-foreign');
    expect(result.outcome).toContain('somebody else');
    expect(result.after).toBe(foreign);
    /* Not a byte elsewhere either: no journal policy, no systemctl beyond the read before the check. */
    expect(result.journalPolicy).toBe(false);
    expect(result.commands.filter((command) => !command.includes('is-enabled'))).toEqual(
      [],
    );
  });
});
