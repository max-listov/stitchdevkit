import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { execPath } from 'node:process';
import type { ReleaseProject } from '../contract/project.ts';
import type { ProjectIssueSink } from '../contract/project-validation-types.ts';
import { validateProcessWireServices } from '../contract/project-validation-wire.ts';
import {
  type ResolvedWireKitService,
  resolveProcessWireKits,
  type WireServiceProcess,
} from '../contract/wire-kit.ts';
import { wireServiceRefusals } from '../contract/wire-service.ts';
import {
  WIRE_KIT_OUT,
  WIRE_KIT_PROJECT_ID,
  type WireService,
} from '../contract/wire-service-contract.ts';
import { readWireDescriptor } from '../node/service/wire-service-fence.ts';

/** Every process that serves a Wire service, under PM2 or in a managed systemd unit. */
export function wireServiceProcesses(project: ReleaseProject): WireServiceProcess[] {
  const bindings = project.processSupervisor.runtimeBindings?.processes ?? {};
  return project.processes.flatMap((owner) => {
    const wireServices = owner.wireServices ?? bindings[owner.name]?.boot?.wireServices;
    return wireServices?.length ? [{ ...owner, wireServices }] : [];
  });
}

export interface WireKitDescriptorCommand {
  command: string;
  args: string[];
  cwd: string;
  /** Laid over the environment the runner gives the command. */
  env: Record<string, string>;
}

/**
 * Inside a compiled DevKit command `execPath` is that command, not Bun; this variable makes it run
 * the kit's `bin` as Bun would. Bun itself ignores it.
 */
const RUN_AS_BUN = { BUN_BE_BUN: '1' };

export interface WireKitDescriptorWrite {
  service: WireService;
  out: string;
  command: WireKitDescriptorCommand;
}

/** The kit's own descriptor command for one service: its `bin` under this Bun, compiled or not, with the manifest's arguments filled in. */
export function wireKitDescriptorCommand(input: {
  resolved: ResolvedWireKitService;
  out: string;
  cwd: string;
}): WireKitDescriptorCommand {
  const { kit, projectId } = input.resolved;
  return {
    command: execPath,
    args: [
      kit.binFile,
      ...kit.manifest.descriptor.args.map((arg) =>
        arg === WIRE_KIT_PROJECT_ID ? projectId : arg === WIRE_KIT_OUT ? input.out : arg,
      ),
    ],
    cwd: input.cwd,
    env: RUN_AS_BUN,
  };
}

/** Replace the descriptor at `write.out` with what the kit's command writes; a failure names the service. */
export async function runWireKitDescriptor(
  write: WireKitDescriptorWrite,
  run: (command: WireKitDescriptorCommand) => Promise<void>,
): Promise<void> {
  await mkdir(path.dirname(write.out), { recursive: true });
  await rm(write.out, { force: true });
  try {
    await run(write.command);
  } catch (error) {
    throw new Error(
      `wire-kit-descriptor-failed: ${write.service.id}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** The descriptor the node will declare is one the agent reads, and it describes this service. */
export async function assertWireKitDescriptor(
  service: WireService,
  root: string,
): Promise<void> {
  let described: string;
  try {
    described = (await readWireDescriptor(path.join(root, service.descriptor), root))
      .service;
  } catch (error) {
    throw new Error(
      `wire-service-descriptor-refused: ${service.id} at ${service.descriptor}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (described !== service.id)
    throw new Error(
      `wire-service-descriptor-service-differs: ${service.descriptor} describes ${described}, not ${service.id}`,
    );
}

/**
 * The descriptors the engine writes into a release root for its kit services. They are engine
 * output, so an untracked one is not drift of the candidate. A kit that cannot be resolved from
 * that root (an old release, a removed kit) names none, and its descriptor counts as drift.
 */
export function wireKitDescriptorPaths(
  project: ReleaseProject,
  releaseRoot: string,
): string[] {
  const paths: string[] = [];
  for (const owner of wireServiceProcesses(project)) {
    let entries: ReturnType<typeof resolveProcessWireKits>;
    try {
      entries = resolveProcessWireKits({ releaseRoot }, owner);
    } catch {
      // tolerates: a kit that cannot be resolved from this root; it names no descriptor, so one there is drift.
      continue;
    }
    for (const entry of entries)
      if ('kit' in entry) paths.push(entry.service.descriptor.replaceAll('\\', '/'));
  }
  return paths;
}

/** The output of a process that holds a descriptor, as the process declares it. */
function descriptorOutput(
  owner: WireServiceProcess,
  service: WireService,
): string | undefined {
  return owner.outputs.find((declared) => {
    const output = path.posix.normalize(declared).replace(/\/$/, '');
    return (
      output === '.' ||
      service.descriptor === output ||
      service.descriptor.startsWith(`${output}/`)
    );
  });
}

/**
 * Before the candidate is sealed: resolve every kit from the release it was installed into, refuse
 * the services as the node would, write the descriptor of each kit whose output this build produced,
 * and read every descriptor the node will declare where the node will read it: in the candidate, or,
 * for a process that keeps running an output of an earlier release, in that release. A release that
 * would publish no descriptor, or one naming another service, stops here, before anything is
 * activated.
 */
export async function writeWireKitDescriptors(input: {
  project: ReleaseProject;
  releaseRoot: string;
  /** Whether this build produced the output, rather than carrying it over from a release before. */
  built: (output: string) => boolean;
  /** The release root a process keeps running an output from, as it declares the output, when it is not this one. */
  carriedFrom?: (process: string, output: string) => string | undefined;
  run: (command: WireKitDescriptorCommand) => Promise<void>;
}): Promise<void> {
  const resolved = new Map<string, WireService[]>();
  const roots = new Map<WireService, string>();
  const writes: WireKitDescriptorWrite[] = [];
  for (const owner of wireServiceProcesses(input.project)) {
    const entries = resolveProcessWireKits({ releaseRoot: input.releaseRoot }, owner);
    const services = entries.map((entry) => ('kit' in entry ? entry.service : entry));
    resolved.set(owner.name, services);
    for (const service of services) {
      const output = descriptorOutput(owner, service);
      const carried =
        output === undefined ? undefined : input.carriedFrom?.(owner.name, output);
      if (carried !== undefined) roots.set(service, carried);
    }
    for (const entry of entries) {
      if (!('kit' in entry) || !input.built(entry.home)) continue;
      const out = path.join(input.releaseRoot, entry.service.descriptor);
      writes.push({
        service: entry.service,
        out,
        command: wireKitDescriptorCommand({
          resolved: entry,
          out,
          cwd: path.join(input.releaseRoot, owner.cwd),
        }),
      });
    }
  }
  assertResolvedWireServices(input.project, resolved);
  for (const write of writes) await runWireKitDescriptor(write, input.run);
  for (const services of resolved.values())
    for (const service of services)
      await assertWireKitDescriptor(service, roots.get(service) ?? input.releaseRoot);
}

/** The definition-time refusals, now that every kit is a service. */
function assertResolvedWireServices(
  project: ReleaseProject,
  resolved: ReadonlyMap<string, readonly WireService[]>,
): void {
  const issues: string[] = [];
  const sink: ProjectIssueSink = {
    addIssue: (issue) => issues.push(`${issue.path.join('.')}: ${issue.message}`),
  };
  if (project.processSupervisor.runtimeBindings?.kind === 'systemd') {
    const ids = new Set<string>();
    for (const [index, owner] of project.processes.entries()) {
      const services = resolved.get(owner.name) ?? [];
      for (const refusal of wireServiceRefusals({ services, outputs: owner.outputs }))
        sink.addIssue({
          code: 'custom',
          path: ['processes', index, ...refusal.path],
          message: refusal.message,
        });
      for (const service of services) {
        if (ids.has(service.id))
          sink.addIssue({
            code: 'custom',
            path: ['processes', index, 'wireServices'],
            message: `wire service ${service.id} has more than one process owner`,
          });
        ids.add(service.id);
      }
    }
  } else validateProcessWireServices(project, sink, (owner) => resolved.get(owner.name));
  if (issues.length > 0) throw new Error(`wire-service-refused: ${issues.join('; ')}`);
}
