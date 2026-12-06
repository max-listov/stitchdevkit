import path from 'node:path';
import { ambientEnvironmentWithoutInspector } from '../../../../src/command.ts';
import { commandText, runFiniteCommand } from '../../../../src/index.ts';
import { resolveWireKitService } from '../../contract/wire-kit.ts';
import { WireKitProjectIdSchema } from '../../contract/wire-service-contract.ts';
import {
  assertWireKitDescriptor,
  runWireKitDescriptor,
  type WireKitDescriptorCommand,
  wireKitDescriptorCommand,
} from '../../engine/wire-kit-descriptors.ts';

/** The kit's descriptor command is a few lines of JSON; a minute is far past any honest run. */
const DESCRIPTOR_COMMAND_TIMEOUT_MS = 60_000;
const DESCRIPTOR_COMMAND_OUTPUT_BYTES = 65_536;

async function runDescriptorCommand(command: WireKitDescriptorCommand): Promise<void> {
  const result = await runFiniteCommand({
    argv: [command.command, ...command.args],
    cwd: command.cwd,
    environment: ambientEnvironmentWithoutInspector(command.env),
    descendants: 'terminate-after-leader',
    timeoutMs: DESCRIPTOR_COMMAND_TIMEOUT_MS,
    output: { capture: { maxBytes: DESCRIPTOR_COMMAND_OUTPUT_BYTES } },
  });
  if (result.exitCode !== 0)
    throw new Error(
      `exit ${result.exitCode ?? result.signal}: ${commandText(result, 'stderr', { trim: true })}`,
    );
}

/** What `node-service-declare --kit` needs to join the node's policy to the kit's service. */
export interface KitWireService {
  service: string;
  endpointPath: string;
  socketPath: string;
  /** The descriptor the kit's command wrote, inside `descriptorRoot`. */
  descriptorFile: string;
  descriptorRoot: string;
}

/**
 * A stand's service from the kit that serves it: the same resolution the release makes of a kit it
 * ships (`resolveWireKitService`), the same descriptor command and the same check of what it wrote
 * (`wire-kit-descriptors`), with the stand's directories in place of a release's.
 *
 * The kit is read from `<from>/node_modules` and never from above it. The descriptor is written to
 * `<descriptorRoot>/.wire/<service>.json`. The socket is the one given, or else the variable the
 * kit's manifest names for it, which is how the stand starts the service.
 */
export async function resolveKitWireService(input: {
  kit: string;
  project: string;
  from: string;
  descriptorRoot: string;
  socket?: string;
  environment: Readonly<Record<string, string | undefined>>;
  run?: (command: WireKitDescriptorCommand) => Promise<void>;
}): Promise<KitWireService> {
  const project = WireKitProjectIdSchema.parse(input.project);
  const from = path.resolve(input.from);
  const descriptorRoot = path.resolve(input.descriptorRoot);
  const resolved = resolveWireKitService({
    kit: input.kit,
    projectId: project,
    from,
    boundary: from,
    home: () => '.',
    owner: `project ${project}`,
  });
  const { service } = resolved;
  const socketPath = input.socket ?? input.environment[service.socketEnvironment];
  if (socketPath === undefined || socketPath === '')
    throw new Error(
      `wire-kit-socket-unnamed: pass --socket, or set ${service.socketEnvironment}, the variable ${input.kit} reads its socket from`,
    );
  const out = path.join(descriptorRoot, service.descriptor);
  await runWireKitDescriptor(
    {
      service,
      out,
      command: wireKitDescriptorCommand({ resolved, out, cwd: from }),
    },
    input.run ?? runDescriptorCommand,
  );
  await assertWireKitDescriptor(service, descriptorRoot);
  return {
    service: service.id,
    endpointPath: service.endpointPath,
    socketPath,
    descriptorFile: out,
    descriptorRoot,
  };
}
