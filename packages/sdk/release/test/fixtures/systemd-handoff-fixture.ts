import { expect } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  createSystemdSupervisor,
  createSystemdSupervisorWithHandoff,
} from '../../src/adapters/systemd.ts';
import type {
  SystemdProcessBinding,
  SystemdSupervisorDriver,
  SystemdUnitInstallCheckpoint,
  SystemdUnitObservation,
  SystemdUnitState,
} from '../../src/adapters/systemd-host-driver.ts';
import type { SystemdTargetBindingHandoff } from '../../src/adapters/systemd-runtime.ts';
import type { ReleaseProcessContext } from '../../src/contract/adapters.ts';
import type { SingleInstanceDeclaration } from '../../src/contract/single-instance.ts';
import { ProcessActivationFailure } from '../../src/process/process-activation.ts';
import type { ReleaseProcessBinding } from '../../src/process/process-binding.ts';
import { createRuntimeGeneration } from '../../src/runtime/generation.ts';
import { createRevisionBoundSystemdUnit } from '../../src/supervisor/systemd-boot-binding.ts';
import { boundReleaseProject } from './bound-release-project.ts';
import { portableProject } from './portable-project.ts';

export const PREVIOUS_SHA = 'a'.repeat(40);
export const TARGET_SHA = 'b'.repeat(40);
export const CANONICAL_PORTS = { API_PORT: '4000', WEB_PORT: '3000' };

const PROCESS_NAMES = ['api', 'worker', 'web'];
const ENV_BIN = '/usr/bin/env';

export interface HandoffFakeUnitRecord {
  state: SystemdUnitState;
  pid: number;
  restartCount: number;
  startedAt: number;
  env: Record<string, string>;
  pendingEnv?: Record<string, string>;
  cwd: string;
  executable: string;
  argv: string[];
  definitionSha256?: string;
  pendingDefinitionSha256?: string;
  unitBytes: Uint8Array | null;
  unreadPollsRemaining?: number;
}

function unitRecord(overrides: Partial<HandoffFakeUnitRecord>): HandoffFakeUnitRecord {
  return {
    state: 'inactive',
    pid: 0,
    restartCount: 0,
    startedAt: 0,
    env: {},
    cwd: '',
    executable: ENV_BIN,
    argv: [ENV_BIN],
    unitBytes: null,
    ...overrides,
  };
}

export class HandoffSystemdDriver implements SystemdSupervisorDriver {
  readonly calls: string[] = [];
  readonly units = new Map<string, HandoffFakeUnitRecord>();
  failInstallFor: string | null = null;
  failStartFor: string | null = null;
  private nextPid = 7000;

  seed(unit: string, record: HandoffFakeUnitRecord): void {
    this.units.set(unit, { ...record, env: { ...record.env }, argv: [...record.argv] });
  }

  async observe(unit: string): Promise<SystemdUnitObservation> {
    const entry = this.units.get(unit);
    if (!entry) {
      return {
        unit,
        state: 'inactive',
        loadState: 'not-found',
        activeState: 'inactive',
        subState: 'dead',
        pid: 0,
        restartCount: 0,
        startedAt: 0,
        runtime: null,
      };
    }
    const active = entry.state === 'active';
    const base: Omit<SystemdUnitObservation, 'runtime'> = {
      unit,
      state: entry.state,
      loadState: 'loaded',
      activeState: active ? 'active' : entry.state,
      subState: active ? 'running' : 'dead',
      pid: active ? entry.pid : 0,
      restartCount: entry.restartCount,
      startedAt: entry.startedAt,
      ...(entry.definitionSha256 ? { definitionSha256: entry.definitionSha256 } : {}),
    };
    if (active && (entry.unreadPollsRemaining ?? 0) > 0) {
      entry.unreadPollsRemaining = (entry.unreadPollsRemaining ?? 0) - 1;
      return { ...base, runtime: null };
    }
    return {
      ...base,
      startTime: {
        status: 'known',
        value: entry.startedAt,
        domain: 'monotonic',
        unit: 'microseconds',
        bootId: '22222222-2222-4222-8222-222222222222',
      },
      runtime: active
        ? {
            environment: { ...entry.env },
            cwd: entry.cwd,
            argv: [...entry.argv],
            executable: entry.executable,
          }
        : null,
    };
  }

  async writeBinding(
    _context: ReleaseProcessContext,
    processName: string,
    environment: Readonly<Record<string, string>>,
  ): Promise<void> {
    this.calls.push(`writeBinding:${processName}`);
    const unit = `${processName}.service`;
    const existing = this.units.get(unit);
    if (existing) {
      existing.pendingEnv = { ...environment };
      return;
    }
    const releaseRoot = environment.DEVKIT_RELEASE_ROOT ?? '';
    this.units.set(
      unit,
      unitRecord({
        env: { ...environment },
        pendingEnv: { ...environment },
        cwd: releaseRoot,
        argv: [ENV_BIN, path.join(releaseRoot, `dist/${processName}.js`)],
      }),
    );
  }

  async installUnit(
    _context: ReleaseProcessContext,
    unit: string,
    expectedSha256: string,
  ): Promise<SystemdUnitInstallCheckpoint> {
    this.calls.push(`installUnit:${unit}`);
    if (this.failInstallFor === unit) {
      this.failInstallFor = null;
      throw new Error(`injected installUnit failure for ${unit}`);
    }
    const existing = this.units.get(unit);
    const previousContents = existing?.unitBytes ?? null;
    const target = existing ?? unitRecord({});
    target.unitBytes = new TextEncoder().encode(expectedSha256);
    target.pendingDefinitionSha256 = expectedSha256;
    this.units.set(unit, target);
    return { unit, previousContents, wasEnabled: true };
  }

  async commitUnits(checkpoints: readonly SystemdUnitInstallCheckpoint[]): Promise<void> {
    this.calls.push(`commitUnits:${checkpoints.map((one) => one.unit).join(',')}`);
  }

  async restoreUnit(checkpoint: SystemdUnitInstallCheckpoint): Promise<void> {
    this.calls.push(`restoreUnit:${checkpoint.unit}`);
    const existing = this.units.get(checkpoint.unit);
    if (!existing) return;
    if (checkpoint.previousContents === null) {
      this.units.delete(checkpoint.unit);
      return;
    }
    existing.unitBytes = checkpoint.previousContents;
    existing.pendingDefinitionSha256 = new TextDecoder().decode(
      checkpoint.previousContents,
    );
  }

  async stop(unit: string): Promise<void> {
    this.calls.push(`stop:${unit}`);
    const entry = this.units.get(unit);
    if (!entry) {
      throw new Error(`systemctl stop ${unit} exited 5: Unit ${unit} not loaded.`);
    }
    entry.state = 'inactive';
  }

  async start(unit: string): Promise<void> {
    this.calls.push(`start:${unit}`);
    const entry = this.units.get(unit);
    if (!entry) throw new Error(`Missing unit: ${unit}`);
    if (this.failStartFor === unit) {
      this.failStartFor = null;
      entry.state = 'failed';
      throw new Error(`injected start failure for ${unit}`);
    }
    if (entry.pendingEnv) {
      entry.env = { ...entry.pendingEnv };
      const releaseRoot = entry.env.DEVKIT_RELEASE_ROOT ?? '';
      const script = path.join(releaseRoot, `dist/${unit.replace(/\.service$/, '')}.js`);
      entry.cwd = releaseRoot;
      entry.executable = ENV_BIN;
      entry.argv = [ENV_BIN, script];
    }
    if (entry.pendingDefinitionSha256 !== undefined) {
      entry.definitionSha256 = entry.pendingDefinitionSha256;
    }
    this.nextPid += 1;
    entry.state = 'active';
    entry.pid = this.nextPid;
    entry.restartCount += 1;
    entry.startedAt += 1_000;
  }

  async restart(unit: string): Promise<void> {
    this.calls.push(`restart:${unit}`);
    await this.stop(unit);
    await this.start(unit);
  }
}

function handoffProcessSpec(
  name: string,
  portEnv: string[],
  dependsOn?: string[],
  singleInstance?: SingleInstanceDeclaration,
) {
  return {
    name,
    cwd: '.',
    executable: `dist/${name}.js`,
    outputs: ['dist'],
    runtimeStatePaths: [],
    stateRootEnv: [],
    portEnv,
    ...(dependsOn ? { dependsOn } : {}),
    ...(singleInstance !== undefined ? { singleInstance } : {}),
    logs: {
      out: `logs/${name}.out`,
      error: `logs/${name}.err`,
      combined: `logs/${name}.log`,
    },
  };
}

export function makeHandoffProject(
  runtimeRoot: string,
  driver: SystemdSupervisorDriver,
  handoff?: SystemdTargetBindingHandoff | null,
  /** A readiness of the roles and the routes that serve them, for a release through the switch. */
  served?: {
    probe: NonNullable<SystemdProcessBinding['boot']>['probe'];
    routes: ReadonlyArray<{ id: string; targetId: string }>;
    singleInstance?: Partial<Record<'api' | 'worker' | 'web', SingleInstanceDeclaration>>;
  },
) {
  const boot: SystemdProcessBinding['boot'] = {
    launcher: ENV_BIN,
    args: [],
    user: 'app',
    group: 'app',
    probe: served?.probe ?? { kind: 'application-state', timeoutMs: 2_000 },
  };
  const processes: Record<string, SystemdProcessBinding> = Object.fromEntries(
    PROCESS_NAMES.map((name) => [name, { unit: `${name}.service`, boot }]),
  );
  const supervisor =
    handoff === undefined
      ? createSystemdSupervisor({ driver, processes })
      : createSystemdSupervisorWithHandoff({ driver, processes }, handoff);
  return boundReleaseProject({
    ...portableProject,
    id: 'zero-downtime-systemd',
    runtimeRoot,
    environmentFile: path.join(runtimeRoot, 'state/app.env'),
    runtimeErrorSignals: { errorLog: [], combinedLog: ['FATAL'] },
    environmentNames: { required: [], ports: ['API_PORT', 'WEB_PORT'], database: [] },
    observation: { enabled: true, deploymentId: 'primary', environment: 'production' },
    processSupervisor: supervisor,
    runtimeManifest: {
      policy: {
        mode: 'production',
        dev: false,
        watch: false,
        hmr: false,
        build: false,
        typecheck: false,
      },
      targets: PROCESS_NAMES.map((id) => ({
        id,
        kind: 'systemd',
        unit: `${id}.service`,
        lifecycle: 'continuous',
        criticality: 'critical',
        resourceBudget: { memoryMb: 256, cpuPercent: 100 },
        operator: { app: 'zero-downtime-systemd', process: id },
      })),
      ...(served ? { routes: served.routes.map((route) => ({ ...route })) } : {}),
    },
    processes: [
      handoffProcessSpec('api', ['API_PORT'], undefined, served?.singleInstance?.api),
      handoffProcessSpec('worker', [], undefined, served?.singleInstance?.worker),
      handoffProcessSpec('web', ['WEB_PORT'], ['api'], served?.singleInstance?.web),
    ],
    probes: [],
  });
}

export async function seedHandoffReleaseTree(
  runtimeRoot: string,
  sha: string,
  project: ReturnType<typeof makeHandoffProject>,
  issuedPorts: Readonly<Record<string, string>>,
): Promise<{ releaseRoot: string; unitShaByProcess: Record<string, string> }> {
  const releaseRoot = path.join(runtimeRoot, 'releases', sha);
  await mkdir(path.join(releaseRoot, 'dist'), { recursive: true });
  for (const name of PROCESS_NAMES) {
    await writeFile(path.join(releaseRoot, `dist/${name}.js`), `// ${sha} ${name}\n`);
  }
  const seedContext: ReleaseProcessContext = {
    project,
    sha,
    releaseRoot,
    currentLink: path.join(runtimeRoot, 'current'),
    stateRoot: path.join(runtimeRoot, 'state'),
    issuedPorts,
  };
  await writeFile(
    path.join(releaseRoot, '.release.json'),
    JSON.stringify({
      sha,
      runtimeGenerations: Object.fromEntries(
        project.processes.map((entry) => [
          entry.name,
          createRuntimeGeneration(seedContext, entry.name),
        ]),
      ),
    }),
  );
  const unitShaByProcess = Object.fromEntries(
    PROCESS_NAMES.map((name) => {
      const binding = project.processSupervisor.runtimeBindings?.processes[name];
      if (!binding) throw new Error(`Missing systemd binding for ${name}`);
      const rendered = createRevisionBoundSystemdUnit({
        project,
        releaseSha: sha,
        processName: name,
        binding,
        issuedPorts,
      });
      if (!rendered) throw new Error(`Missing rendered systemd unit for ${name}`);
      return [name, rendered.sha256];
    }),
  );
  return { releaseRoot, unitShaByProcess };
}

export function seedActiveCanonicalUnits(input: {
  driver: HandoffSystemdDriver;
  sha: string;
  releaseRoot: string;
  stateRoot: string;
  ports: Readonly<Record<string, string>>;
  unitShaByProcess: Readonly<Record<string, string>>;
}): void {
  const portByProcess: Record<string, Record<string, string>> = {
    api: { API_PORT: input.ports.API_PORT ?? '4000' },
    worker: {},
    web: { WEB_PORT: input.ports.WEB_PORT ?? '3000' },
  };
  let pid = 1000;
  for (const name of PROCESS_NAMES) {
    pid += 1;
    const sha256 = input.unitShaByProcess[name] ?? '';
    const script = path.join(input.releaseRoot, `dist/${name}.js`);
    input.driver.seed(
      `${name}.service`,
      unitRecord({
        state: 'active',
        pid,
        restartCount: 1,
        startedAt: 100_000 + pid,
        env: {
          DEVKIT_RELEASE_SHA: input.sha,
          DEVKIT_RELEASE_ROOT: input.releaseRoot,
          DEVKIT_RELEASE_STATE_ROOT: input.stateRoot,
          ...(portByProcess[name] ?? {}),
        },
        cwd: input.releaseRoot,
        argv: [ENV_BIN, script],
        definitionSha256: sha256,
        unitBytes: new TextEncoder().encode(sha256),
      }),
    );
  }
}

export function seedStandbyUnits(input: {
  driver: HandoffSystemdDriver;
  releaseRoot: string;
  stateRoot: string;
  standbyPorts: Readonly<Record<'API_PORT' | 'WEB_PORT', string>>;
  targets: ReadonlyArray<readonly [string, 'API_PORT' | 'WEB_PORT', number]>;
  startedAt: number;
  unreadPollsRemaining?: number;
}): void {
  for (const [name, portKey, pid] of input.targets) {
    const script = path.join(input.releaseRoot, `dist/${name}.js`);
    input.driver.seed(
      `${name}-standby.service`,
      unitRecord({
        state: 'active',
        pid,
        startedAt: input.startedAt,
        env: {
          DEVKIT_RELEASE_SHA: TARGET_SHA,
          DEVKIT_RELEASE_ROOT: input.releaseRoot,
          DEVKIT_RELEASE_STATE_ROOT: input.stateRoot,
          [portKey]: input.standbyPorts[portKey],
        },
        cwd: input.releaseRoot,
        argv: [ENV_BIN, script],
        ...(input.unreadPollsRemaining !== undefined
          ? { unreadPollsRemaining: input.unreadPollsRemaining }
          : {}),
      }),
    );
  }
}

export function makeHandoffBindings(input: {
  sha: string;
  releaseRoot: string;
  unitShaByProcess: Readonly<Record<string, string>>;
  skipWorker?: { sha: string; releaseRoot: string; unitSha: string };
}): Record<string, ReleaseProcessBinding> {
  const build = (sha: string, releaseRoot: string, digest?: string) => ({
    sha,
    releaseRoot,
    outputs: {},
    supervisorDefinitionSha256: digest,
  });
  const w = input.skipWorker;
  return {
    api: build(input.sha, input.releaseRoot, input.unitShaByProcess.api),
    worker: w
      ? build(w.sha, w.releaseRoot, w.unitSha)
      : build(input.sha, input.releaseRoot, input.unitShaByProcess.worker),
    web: build(input.sha, input.releaseRoot, input.unitShaByProcess.web),
  };
}

export function activationFailure(value: unknown): ProcessActivationFailure {
  expect(value).toBeInstanceOf(ProcessActivationFailure);
  if (!(value instanceof ProcessActivationFailure))
    throw new Error('Expected ProcessActivationFailure');
  return value;
}
