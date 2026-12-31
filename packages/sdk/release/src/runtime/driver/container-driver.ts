import path from 'node:path';
import type { runFiniteCommand } from '../../../../src/command.ts';
import type { RuntimeTarget } from '../../contract/runtime-owner.ts';
import { readContainerLog } from '../logs/container-logs.ts';
import { hostOutputText, RUNTIME_HOST_OUTPUT_MAX_BYTES } from '../logs/host-output.ts';
import type {
  ObservedTargetListing,
  ObservedTargetSighting,
} from '../target/observed-targets.ts';
import type { RuntimeTargetAdapter } from './drivers.ts';
import {
  createDelegatedManagerAdapter,
  type ManagerObservation,
} from './manager-adapter.ts';
import { assertRuntimeManagerCommandSucceeded } from './manager-command.ts';
import { startedAtFromTimestamp } from './start-time.ts';

type ContainerTarget = Extract<RuntimeTarget, { kind: 'container' }>;
const COMPOSE_DIRECTORY = 'com.docker.compose.project.working_dir';
const COMPOSE_SERVICE = 'com.docker.compose.service';

/*
 * One label in the listing template. Docker's `ps` hands the template a string of
 * labels and a `Label` method; Podman's hands it a map and has no such method.
 */
function label(engine: 'docker' | 'podman', name: string): string {
  return engine === 'docker' ? `{{.Label "${name}"}}` : `{{index .Labels "${name}"}}`;
}

export function createContainerRuntimeAdapter(input: {
  nodeId: string;
  bootId: () => Promise<string>;
  command: typeof runFiniteCommand;
  /**
   * Which engines this node found, and under which scope to ask them.
   *
   * Enumeration needs what a single target carries in its own fields, and there
   * is no target to read them from — so the node states it once. Without this the
   * kind refuses to enumerate by name rather than asking an engine nobody
   * confirmed is installed.
   */
  enumerate?: {
    engines: readonly ('docker' | 'podman')[];
    managerScope?: string;
  };
}): RuntimeTargetAdapter<ContainerTarget> {
  const command = (target: ContainerTarget) =>
    target.engine === 'docker' ? '/usr/bin/docker' : '/usr/bin/podman';
  const scope = (target: ContainerTarget) =>
    target.engine === 'docker'
      ? ['--context', target.managerScope]
      : ['--connection', target.managerScope];
  const enumeration = input.enumerate;
  /*
   * What the engine is holding, asked without a name. `--all` because a stopped
   * container is still an address a person acts on, and `--no-trunc` because the
   * id is what the target carries while the name is what the person reads.
   */
  const listObserved = enumeration
    ? async (signal: AbortSignal): Promise<ObservedTargetListing> => {
        const managerScope = enumeration.managerScope ?? 'default';
        const targets: ObservedTargetSighting[] = [];
        for (const engine of enumeration.engines) {
          const result = await input.command({
            argv: [
              engine === 'docker' ? '/usr/bin/docker' : '/usr/bin/podman',
              ...(engine === 'docker'
                ? ['--context', managerScope]
                : ['--connection', managerScope]),
              'ps',
              '--all',
              '--no-trunc',
              '--format',
              `{{.ID}}\t{{.Names}}\t{{.State}}\t{{.Image}}\t${label(engine, COMPOSE_DIRECTORY)}\t${label(engine, COMPOSE_SERVICE)}`,
            ],
            environment: 'ambient',
            descendants: 'terminate-after-leader',
            output: { capture: { maxBytes: RUNTIME_HOST_OUTPUT_MAX_BYTES } },
            signal,
          });
          if (result.exitCode !== 0)
            return {
              status: 'unavailable',
              reason:
                hostOutputText(result, 'stderr').trim() ||
                `${engine} could not list containers`,
            };
          for (const line of hostOutputText(result, 'stdout').split('\n')) {
            const [containerId, name, state, image, composeDirectory, service] = line
              .trim()
              .split('\t');
            if (!containerId || !name || !state) continue;
            if (!/^[a-f0-9]{12,64}$/.test(containerId)) continue;
            targets.push({
              identity: name,
              status: state === 'running' ? 'running' : 'stopped',
              detail: image || undefined,
              target: { kind: 'container', engine, managerScope, containerId },
              /*
               * The compose project's directory survives `docker compose up
               * --force-recreate`; the container id does not. An absent label is an
               * empty column, and a container started without compose has none.
               */
              ...(composeDirectory && path.isAbsolute(composeDirectory)
                ? {
                    compose: {
                      workingDirectory: composeDirectory,
                      ...(service ? { service } : {}),
                    },
                  }
                : {}),
            });
          }
        }
        return { status: 'listed', targets };
      }
    : undefined;
  const observe = async (
    target: ContainerTarget,
    signal: AbortSignal,
  ): Promise<ManagerObservation> => {
    const result = await input.command({
      argv: [
        command(target),
        ...scope(target),
        'inspect',
        '--format',
        '{{.State.Running}} {{.State.StartedAt}}',
        target.containerId,
      ],
      environment: 'ambient',
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: RUNTIME_HOST_OUTPUT_MAX_BYTES } },
      signal,
    });
    if (result.exitCode !== 0)
      return {
        status: 'unknown',
        reason:
          hostOutputText(result, 'stderr').trim() || 'container target is unavailable',
      };
    const [running, startedAt] = hostOutputText(result, 'stdout').trim().split(/\s+/, 2);
    return running === 'true' && startedAt
      ? {
          status: 'running',
          startToken: startedAt,
          invocation: startedAt,
          startedAt: startedAtFromTimestamp(startedAt),
        }
      : { status: 'stopped' };
  };
  const effect = async (
    verb: 'start' | 'stop',
    target: ContainerTarget,
    signal: AbortSignal,
  ) =>
    assertRuntimeManagerCommandSucceeded(
      await input.command({
        argv: [command(target), ...scope(target), verb, target.containerId],
        environment: 'ambient',
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: RUNTIME_HOST_OUTPUT_MAX_BYTES } },
        signal,
      }),
    );
  /**
   * The engine's log, positioned by the engine's own stamp.
   *
   * Not `logSources`: the file belongs to the engine and lives under its root, so
   * a node that named the path would be reading somebody else's storage and would
   * break the first time the driver changed. The engine is asked instead, and its
   * stamp is mapped into the same opaque token every other kind hands out.
   */
  const readLog: RuntimeTargetAdapter<ContainerTarget>['readLog'] = async (request) => {
    const engine = [command(request.target), ...scope(request.target)] as const;
    const { containerId } = request.target;
    request.onSource?.({
      files: [],
      commands: [
        {
          ...(request.stream === 'combined'
            ? {}
            : { channel: request.stream === 'out' ? 'stdout' : 'stderr' }),
          argv: (since) => [
            ...engine,
            'logs',
            '--follow',
            '--since',
            String(since),
            containerId,
          ],
        },
        /* The first one ends with the container; its next start is what brings it back. */
        {
          channel: 'stdout',
          argv: (since) => [
            ...engine,
            'events',
            '--since',
            String(since),
            '--filter',
            `container=${containerId}`,
            '--filter',
            'event=start',
            '--format',
            '{{.Time}}',
          ],
        },
      ],
    });
    return readContainerLog({
      query: {
        command: input.command,
        engineCommand: command(request.target),
        scopeArgs: scope(request.target),
        containerRef: request.target.containerId,
        signal: request.signal,
      },
      stream: request.stream,
      ...(request.after === undefined ? {} : { after: request.after }),
      maxBytes: request.maxBytes,
      maxLines: request.maxLines,
      ...(request.secrets === undefined ? {} : { secrets: request.secrets }),
      ...(request.declaredSecretNames === undefined
        ? {}
        : { declaredSecretNames: request.declaredSecretNames }),
    });
  };
  return createDelegatedManagerAdapter({
    nodeId: input.nodeId,
    bootId: input.bootId,
    identity: (target) =>
      `container:${target.engine}:${target.managerScope}:${target.containerId}`,
    readLog,
    ...(listObserved ? { listObserved } : {}),
    observe,
    start: (target, signal) => effect('start', target, signal),
    stop: (target, signal) => effect('stop', target, signal),
  });
}
