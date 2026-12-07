import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createSystemdSupervisor } from '../../src/adapters/systemd.ts';
import type {
  SystemdProcessBinding,
  SystemdSupervisorDriver,
  SystemdUnitInstallCheckpoint,
  SystemdUnitObservation,
  SystemdUnitState,
} from '../../src/adapters/systemd-host-driver.ts';
import type { ReleaseProcessContext } from '../../src/contract/adapters.ts';
import { defineReleaseProject } from '../../src/contract/project.ts';
import type { ReleaseProcessBinding } from '../../src/process/process-binding.ts';
import { createRuntimeGeneration } from '../../src/runtime/generation.ts';
import { portableProject } from './portable-project.ts';

export const PREVIOUS_SHA = '1'.repeat(40);
export const TARGET_SHA = '2'.repeat(40);

const PROCESS_NAMES = ['api', 'worker', 'web'];

export interface OrderedFakeUnitRecord {
  state: SystemdUnitState;
  pid: number;
  restartCount: number;
  startedAt: number;
  env: Record<string, string>;
  pendingEnv?: Record<string, string>;
  cwd: string;
  executable: string;
  argv?: string[];
  definitionSha256?: string;
  pendingDefinitionSha256?: string;
  unitBytes: Uint8Array | null;
}

export class OrderedSystemdDriver implements SystemdSupervisorDriver {
  readonly calls: string[] = [];
  readonly units = new Map<string, OrderedFakeUnitRecord>();
  failWriteBindingFor: string | null = null;
  failStartFor: string | null = null;
  private nextPid = 5000;

  seed(unit: string, record: OrderedFakeUnitRecord): void {
    this.units.set(unit, {
      ...record,
      env: { ...record.env },
      ...(record.argv ? { argv: [...record.argv] } : {}),
    });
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
    return {
      unit,
      state: entry.state,
      loadState: 'loaded',
      activeState: entry.state === 'active' ? 'active' : entry.state,
      subState: entry.state === 'active' ? 'running' : 'dead',
      pid: entry.state === 'active' ? entry.pid : 0,
      restartCount: entry.restartCount,
      startedAt: entry.startedAt,
      startTime: {
        status: 'known',
        value: entry.startedAt,
        domain: 'monotonic',
        unit: 'microseconds',
        bootId: '11111111-1111-4111-8111-111111111111',
      },
      ...(entry.definitionSha256 ? { definitionSha256: entry.definitionSha256 } : {}),
      runtime:
        entry.state === 'active'
          ? {
              environment: { ...entry.env },
              cwd: entry.cwd,
              argv: entry.argv ? [...entry.argv] : [entry.executable],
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
    if (this.failWriteBindingFor === processName) {
      this.failWriteBindingFor = null;
      throw new Error(`injected writeBinding failure for ${processName}`);
    }
    const unit = `${processName}.service`;
    const existing = this.units.get(unit);
    if (existing) {
      existing.pendingEnv = { ...environment };
      return;
    }
    const releaseRoot = environment.DEVKIT_RELEASE_ROOT ?? '';
    this.units.set(unit, {
      state: 'inactive',
      pid: 0,
      restartCount: 0,
      startedAt: 0,
      env: { ...environment },
      pendingEnv: { ...environment },
      cwd: releaseRoot,
      executable: path.join(releaseRoot, `dist/${processName}.js`),
      unitBytes: null,
    });
  }

  async installUnit(
    _context: ReleaseProcessContext,
    unit: string,
    expectedSha256: string,
  ): Promise<SystemdUnitInstallCheckpoint> {
    this.calls.push(`installUnit:${unit}`);
    const existing = this.units.get(unit);
    const previousContents = existing?.unitBytes ?? null;
    const nextBytes = new TextEncoder().encode(expectedSha256);
    if (existing) {
      existing.unitBytes = nextBytes;
      existing.pendingDefinitionSha256 = expectedSha256;
    } else {
      this.units.set(unit, {
        state: 'inactive',
        pid: 0,
        restartCount: 0,
        startedAt: 0,
        env: {},
        cwd: '',
        executable: '/usr/bin/env',
        argv: ['/usr/bin/env'],
        pendingDefinitionSha256: expectedSha256,
        unitBytes: nextBytes,
      });
    }
    return {
      unit,
      previousContents,
      wasEnabled: previousContents !== null,
    };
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
      const processName = unit.replace(/\.service$/, '');
      const script = path.join(releaseRoot, `dist/${processName}.js`);
      entry.cwd = releaseRoot;
      if (entry.executable === '/usr/bin/env') {
        entry.argv = ['/usr/bin/env', script];
      } else {
        entry.executable = script;
        entry.argv = [script];
      }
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

function dependsOnProcessSpec(name: string, dependsOn?: string[]) {
  return {
    name,
    cwd: '.',
    executable: `dist/${name}.js`,
    outputs: ['dist'],
    runtimeStatePaths: [],
    stateRootEnv: [],
    portEnv: [],
    ...(dependsOn ? { dependsOn } : {}),
    logs: {
      out: `logs/${name}.out`,
      error: `logs/${name}.err`,
      combined: `logs/${name}.log`,
    },
  };
}

export function makeDependsOnProject(
  runtimeRoot: string,
  driver: SystemdSupervisorDriver,
  options: {
    webDependsOn?: string[];
    workerDependsOn?: string[];
    withBoot?: boolean;
  } = {},
) {
  const boot: SystemdProcessBinding['boot'] = options.withBoot
    ? {
        launcher: '/usr/bin/env',
        args: [],
        user: 'app',
        group: 'app',
        probe: { kind: 'application-state', timeoutMs: 5_000 },
      }
    : undefined;
  return defineReleaseProject({
    ...portableProject,
    id: 'multi-systemd',
    runtimeRoot,
    environmentFile: path.join(runtimeRoot, 'state/app.env'),
    runtimeErrorSignals: { errorLog: [], combinedLog: ['FATAL'] },
    observation: {
      enabled: true,
      deploymentId: 'primary',
      environment: 'production',
    },
    processSupervisor: createSystemdSupervisor({
      driver,
      processes: {
        api: { unit: 'api.service', ...(boot ? { boot } : {}) },
        worker: { unit: 'worker.service', ...(boot ? { boot } : {}) },
        web: { unit: 'web.service', ...(boot ? { boot } : {}) },
      },
    }),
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
        operator: { app: 'multi-systemd', process: id },
      })),
    },
    processes: [
      dependsOnProcessSpec('api'),
      dependsOnProcessSpec('worker', options.workerDependsOn),
      dependsOnProcessSpec('web', options.webDependsOn),
    ],
    probes: [],
  });
}

export async function seedDependsOnReleaseTree(
  runtimeRoot: string,
  sha: string,
  project: ReturnType<typeof makeDependsOnProject>,
): Promise<string> {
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
  return releaseRoot;
}

export function makeDependsOnBindings(
  sha: string,
  releaseRoot: string,
): Record<string, ReleaseProcessBinding> {
  return {
    api: { sha, releaseRoot, outputs: {} },
    worker: { sha, releaseRoot, outputs: {} },
    web: { sha, releaseRoot, outputs: {} },
  };
}
