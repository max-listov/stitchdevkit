#!/usr/bin/env bun

import path from 'node:path';
import { z } from 'zod';
import { nodeTargetRoot } from '../../../../src/node-target-root.ts';
import { declareConsumerUpdateAuthority } from '../../consumer-update/authority-declare.ts';
import { CONSUMER_UPDATE_AUTHORITY_SERVICE } from '../../consumer-update/authority-policy.ts';
import { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import { readHostAppsProfile } from '../../host-apps/profile.ts';
import { runNodeCommandMain } from '../commands/answer.ts';
import {
  nodeObservationDeclaration,
  nodeObservationDeclarationFileIn,
  registerNodeObservationDeclaration,
} from '../observation/declaration.ts';
import {
  NODE_OBSERVATION_DESCRIPTOR,
  nodeObservationDescriptorFileIn,
} from '../observation/descriptor.ts';
import {
  NodeCliUsageError,
  nodeOption,
  parseFixedNodeReleaseArguments,
} from '../release/cli-arguments.ts';
import { publishNodeServiceDeclaration } from './declare.ts';
import { resolveKitWireService } from './wire-kit-declaration.ts';
import { declareWireService } from './wire-service.ts';

/**
 * What this command answers, in three shapes rather than two.
 *
 * A node that declares no callers, a node that would publish, and a node that
 * did are different states; a reader that had to tell them apart from prose
 * would be guessing.
 */
type ServiceDeclarationAnswer =
  | {
      schema: 'node-service-declaration/v1';
      status: 'not-declared';
      detail: string;
    }
  | {
      schema: 'node-service-declaration/v1';
      status: 'would-publish';
      service: string;
      path: string;
      nodeConfigFile: string;
      callers: number;
    }
  | {
      schema: 'node-service-declaration/v1';
      status: 'published';
      service: string;
      path: string;
      sha256: string;
      callers: number;
      listing: 'listed' | 'already-listed';
    };

const KIT_OPTIONS_REPLACED: readonly string[] = [
  '--service',
  '--descriptor',
  '--endpoint-path',
];

/**
 * The service a stand asks for by its kit: `--kit <package> --project <id>` replaces the service
 * name, the descriptor file and the endpoint path with what the kit's manifest says, and runs the
 * kit's descriptor command. Absent without `--kit`.
 */
async function kitRequest(
  options: Record<string, string | number | boolean>,
  input: {
    environment?: Readonly<Record<string, string | undefined>>;
    runDescriptor?: Parameters<typeof resolveKitWireService>[0]['run'];
  },
) {
  const kit = options['--kit'];
  if (kit === undefined) {
    for (const option of ['--project', '--from', '--descriptor-root'])
      if (options[option] !== undefined)
        throw new NodeCliUsageError(
          `wire-kit-option-without-kit: ${option} belongs to --kit`,
          null,
        );
    return null;
  }
  for (const option of KIT_OPTIONS_REPLACED)
    if (options[option] !== undefined)
      throw new NodeCliUsageError(
        `wire-kit-option-conflict: --kit takes the service, descriptor and endpoint from the kit's manifest, so ${option} is not given with it`,
        null,
      );
  const from = path.resolve(
    nodeOption(z.string().min(1), options, '--from', process.cwd()),
  );
  const socket = options['--socket'];
  return resolveKitWireService({
    kit: nodeOption(z.string().min(1), options, '--kit'),
    project: nodeOption(
      z.string({ error: 'wire-kit-project-unnamed: --kit needs --project <id>' }),
      options,
      '--project',
    ),
    from,
    descriptorRoot: nodeOption(z.string().min(1), options, '--descriptor-root', from),
    ...(typeof socket === 'string' ? { socket } : {}),
    environment: input.environment ?? Bun.env,
    ...(input.runDescriptor ? { run: input.runDescriptor } : {}),
  });
}

/**
 * Publish this node's service declaration from the profile it already has.
 *
 * `--kit <package> --project <id>` declares a stand's service from the package that serves it, in
 * one command: see `kitRequest`.
 *
 * The installer does the same thing, and that was the only way to do it — which
 * made a caller list, node policy and nothing to do with a release, wait for
 * one. Worse than waiting: a surface already at the offered version is not
 * reinstalled, so editing the profile did nothing at all until a version moved,
 * and the node looked like it had refused the declaration rather than never
 * having been asked.
 *
 * `--check` answers without writing, because the first question about a
 * declaration is whether the node would publish one at all.
 */
export async function runNodeServiceDeclare(input: {
  args: string[];
  /**
   * The root this node is staged under, when it is not the machine root.
   *
   * A parameter and not a flag: a staged node's commands take it from the
   * root-owned environment the installer gave them, the same channel every other
   * installed command uses, and nothing about a declaration should be selectable
   * from a command line.
   */
  targetRoot?: string;
  write?: (value: string) => void;
  /** Where a kit's socket variable is read from when `--socket` is not given; the process environment by default. */
  environment?: Readonly<Record<string, string | undefined>>;
  /** Runs a kit's descriptor command; the bounded process runner by default. */
  runDescriptor?: Parameters<typeof resolveKitWireService>[0]['run'];
}): Promise<void> {
  const options = parseFixedNodeReleaseArguments(input.args, {
    '--check': 'flag',
    '--format': 'string',
    '--service': 'string',
    '--descriptor': 'string',
    '--socket': 'string',
    '--endpoint-path': 'string',
    '--wait-socket-ms': 'string',
    '--kit': 'string',
    '--project': 'string',
    '--from': 'string',
    '--descriptor-root': 'string',
  });
  const format = nodeOption(z.enum(['human', 'json']), options, '--format', 'human');
  const targetRoot = nodeTargetRoot({ targetRoot: input.targetRoot });
  const profile = await readHostAppsProfile(
    input.targetRoot
      ? {
          profileFile: hostAppsPlatformPaths({ targetRoot: input.targetRoot })
            .profileFile,
        }
      : {},
  );
  const declared = profile.observationService;
  const write = input.write ?? console.log;
  const kit = await kitRequest(options, input);
  const requestedService =
    kit?.service ??
    nodeOption(z.string(), options, '--service', NODE_OBSERVATION_DESCRIPTOR.service);
  /*
   * Any service that is not one of the node's own is an application's. Its descriptor, socket and
   * endpoint come from the application; its callers come from the profile's `wireServices` policy.
   */
  if (
    requestedService !== NODE_OBSERVATION_DESCRIPTOR.service &&
    requestedService !== CONSUMER_UPDATE_AUTHORITY_SERVICE
  ) {
    const socketPath =
      kit?.socketPath ?? nodeOption(z.string().min(1), options, '--socket');
    const answer = await declareWireService({
      profile,
      paths: hostAppsPlatformPaths(
        input.targetRoot ? { targetRoot: input.targetRoot } : {},
      ),
      targetRoot,
      service: requestedService,
      descriptorFile:
        kit?.descriptorFile ?? nodeOption(z.string().min(1), options, '--descriptor'),
      ...(kit ? { descriptorRoot: kit.descriptorRoot } : {}),
      socketPath,
      /*
       * The declaration may replace nothing but one on this same socket: the previous revision of this
       * application, or the same revision declared again. Another owner's binding is a refusal, and an
       * operator who means to replace it withdraws it first.
       */
      allowedBindings: [{ socketPath }],
      endpointPath:
        kit?.endpointPath ?? nodeOption(z.string().min(1), options, '--endpoint-path'),
      waitSocketMs: nodeOption(
        z.coerce.number().int().min(0).max(120_000),
        options,
        '--wait-socket-ms',
        '0',
      ),
      check: options['--check'] !== undefined,
    });
    write(JSON.stringify(answer));
    return;
  }
  const selectedService = requestedService;
  if (selectedService === CONSUMER_UPDATE_AUTHORITY_SERVICE) {
    const answer = await declareConsumerUpdateAuthority({
      profile,
      paths: hostAppsPlatformPaths(
        input.targetRoot ? { targetRoot: input.targetRoot } : {},
      ),
      targetRoot,
      check: options['--check'] !== undefined,
    });
    write(format === 'json' ? JSON.stringify(answer) : JSON.stringify(answer));
    return;
  }
  if (!declared) {
    const answer: ServiceDeclarationAnswer = {
      schema: 'node-service-declaration/v1',
      status: 'not-declared',
      detail:
        'this node profile declares no observationService, so it publishes no service file',
    };
    write(format === 'json' ? JSON.stringify(answer) : answer.detail);
    return;
  }
  /*
   * The same two paths the installer publishes, resolved the same way.
   *
   * This command answers "what would this node declare", so resolving it any
   * differently would make the answer true about a node nobody installs. Both
   * come from the platform's service root, which on Darwin is under the user's
   * Application Support directory and not the Linux literal these helpers used to
   * build from.
   */
  const platformPaths = hostAppsPlatformPaths(
    input.targetRoot ? { targetRoot: input.targetRoot } : {},
  );
  const serviceRoot = platformPaths.serviceRoot;
  const descriptorPath = nodeObservationDescriptorFileIn(serviceRoot);
  const declarationPath = nodeObservationDeclarationFileIn(serviceRoot);
  const nodeConfigFile =
    targetRoot === '/'
      ? declared.nodeConfigFile
      : path.join(path.resolve(targetRoot), declared.nodeConfigFile.slice(1));
  const declaration = nodeObservationDeclaration({
    descriptorPath,
    /*
     * From the same platform paths as the two above. This command answers "what
     * would this node declare", and a socket resolved any other way makes the
     * answer true about a node nobody runs — which is precisely how a Mac came to
     * declare a door under `/run/stitchdevkit`, a directory that does not exist
     * there, while the service was listening in the application's own run root.
     */
    socketPath: platformPaths.nodeObservationSocket,
    callers: declared.callers,
  });
  if (options['--check'] !== undefined) {
    const answer: ServiceDeclarationAnswer = {
      schema: 'node-service-declaration/v1',
      status: 'would-publish',
      service: declaration.binding.service,
      path: declarationPath,
      nodeConfigFile,
      callers: declaration.callers.length,
    };
    write(
      format === 'json'
        ? JSON.stringify(answer)
        : `would publish ${answer.service} at ${answer.path} for ${answer.callers} caller(s), listed in ${answer.nodeConfigFile}`,
    );
    return;
  }
  const published = await publishNodeServiceDeclaration({
    descriptor: NODE_OBSERVATION_DESCRIPTOR,
    descriptorPath,
    declaration,
    declarationPath,
    register: (declarationTarget) =>
      registerNodeObservationDeclaration({
        nodeConfigFile,
        declarationPath: declarationTarget,
      }),
  });
  const answer: ServiceDeclarationAnswer = {
    schema: 'node-service-declaration/v1',
    status: 'published',
    ...published,
  };
  write(
    format === 'json'
      ? JSON.stringify(answer)
      : `published ${published.service} at ${published.path}, ${published.listing}`,
  );
}

if (import.meta.main)
  await runNodeCommandMain('node-service-declare', () =>
    runNodeServiceDeclare({ args: Bun.argv.slice(2) }),
  );
