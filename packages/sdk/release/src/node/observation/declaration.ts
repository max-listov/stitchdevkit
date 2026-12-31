import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { absolutePath } from '../../../../src/absolute-path.ts';
import { LOG_FOLLOW_STREAM_LIMITS } from '../../log-follow/policy.ts';
import { writeNodeServiceConfiguration } from '../service/config-write.ts';
import { WireCallerSchema, wireDeclarationFile } from '../service/wire-declaration.ts';
import {
  NODE_OBSERVATION_INGRESS_PATH,
  NODE_OBSERVATION_MAX_INFLIGHT,
  NODE_OBSERVATION_MAX_REQUEST_BYTES,
  NODE_OBSERVATION_MAX_RESPONSE_BYTES,
  NODE_OBSERVATION_SERVICE,
  NODE_OBSERVATION_TIMEOUT_MS,
} from './policy.ts';

/**
 * Who a node lets call its observation service.
 *
 * Node policy, on the same border as the port quarantine and the socket grants:
 * a caller is a name on somebody's fleet, and a list of them compiled into a
 * shipped package would be this package deciding who may read a machine it has
 * never seen. The node names the callers; the package decides what a caller may
 * do, which is every operation this service has and nothing else, because every
 * one of them is a read. The node itself is a caller without being named (`observationCallers`).
 *
 * A node that declares none declares no service file at all — which is what
 * every profile written before this field says, and the right reading of it: a
 * service nobody may call is not a service, and writing a declaration with an
 * empty caller list would have published a binding and then refused every call
 * that arrived on it.
 */
export const NodeObservationServiceSchema = z.strictObject({
  /**
   * The node's own wire configuration, whose `services.descriptors` list is
   * the only thing that makes a declaration file load.
   *
   * Declared rather than guessed because the path belongs to the wire agent's
   * installation and not to this package: a default compiled in here would be
   * a claim about where somebody else keeps their configuration, and it would
   * be wrong on the first node that keeps it anywhere else. Absolute, and
   * root-owned on every node that has one.
   */
  nodeConfigFile: absolutePath('wire node configuration path must be absolute'),
  callers: z.array(WireCallerSchema).min(1),
});
export type NodeObservationServiceDeclaration = z.infer<
  typeof NodeObservationServiceSchema
>;

/**
 * As much of the node's wire configuration as this installer has any business
 * knowing: the one array it appends to, and the promise that everything else in
 * the document survives the write.
 *
 * Loose on purpose, in both places. The document belongs to the wire agent, so a
 * section this package has never heard of is not an error — and a strict schema
 * would have refused the whole file the day that agent added one, turning an
 * install into a refusal about somebody else's configuration.
 */
const WireNodeConfigurationSchema = z.looseObject({
  services: z.looseObject({ descriptors: z.array(z.string()).optional() }).optional(),
});

/** Validate with the owning schema, but retain the original object's key order when writing. */
function configurationWithDescriptors(document: unknown, descriptors: string[]) {
  const next = z.record(z.string(), z.unknown()).parse(document);
  const services = z.record(z.string(), z.unknown()).parse(next.services ?? {});
  services.descriptors = descriptors;
  next.services = services;
  return next;
}

/** The declaration beside its descriptor, in this platform's service root. */
export function nodeObservationDeclarationFileIn(serviceRoot: string): string {
  return path.join(path.resolve(serviceRoot), `${NODE_OBSERVATION_SERVICE}.json`);
}

/**
 * The callers of the service: those the node names, and the node itself.
 *
 * A program on a node reads the history of every machine the same way, its own included, and is
 * known on the wire by the name of its node. A list of the other readers alone refused it on the
 * very machine it runs on. An id that is no wire name is not added: no caller can come under it.
 */
function observationCallers(nodeId: string, named: readonly string[]): readonly string[] {
  return named.includes(nodeId) || !WireCallerSchema.safeParse(nodeId).success
    ? named
    : [...named, nodeId];
}

/**
 * The declaration a node's wire agent reads: one binding, and the callers the
 * node grants it to.
 *
 * Every limit and path in it is the policy this package already publishes, so
 * the file cannot drift from the service it describes — the descriptor, the
 * ingress and this declaration derive from one set of constants rather than
 * three copies of the same numbers.
 */
export function nodeObservationDeclaration(input: {
  descriptorPath: string;
  /**
   * Where this node's socket is, asked of the platform and never defaulted.
   *
   * It was optional with a Linux literal behind it, and an optional platform path
   * is the mechanism of a whole family of defects rather than one of them: every
   * caller that forgets it publishes a door that exists on one platform, and the
   * file looks finished. A declaration written that way named
   * `/run/stitchdevkit/...` on a Mac that has no `/run/stitchdevkit` at all, beside
   * a sibling declaration in the same directory that resolved correctly. Required,
   * so forgetting it is a type error instead of a wrong path.
   */
  socketPath: string;
  /** The node that publishes it, which may always read itself. */
  nodeId: string;
  callers: readonly string[];
}) {
  return wireDeclarationFile({
    service: NODE_OBSERVATION_SERVICE,
    descriptorPath: input.descriptorPath,
    socketPath: input.socketPath,
    endpointPath: NODE_OBSERVATION_INGRESS_PATH,
    maxInflight: NODE_OBSERVATION_MAX_INFLIGHT,
    limits: {
      requestBytes: NODE_OBSERVATION_MAX_REQUEST_BYTES,
      responseBytes: NODE_OBSERVATION_MAX_RESPONSE_BYTES,
      timeoutMs: NODE_OBSERVATION_TIMEOUT_MS,
    },
    streamLimits: LOG_FOLLOW_STREAM_LIMITS,
    callers: observationCallers(input.nodeId, input.callers).map((caller) => ({
      caller,
      scope: { kind: 'service-read' },
    })),
  });
}

/**
 * List this node's declaration file in the wire configuration, and change
 * nothing else in it.
 *
 * The array is the one part of that document the service owner writes, so the
 * rest of it — bindings, grants, keys, whatever the wire owner keeps there — is
 * read, carried across and written back untouched. Hence a whole-document
 * rewrite of parsed JSON rather than a textual edit: a line-oriented insertion
 * into a file this package does not own is a guess about its formatting, and it
 * fails silently by producing a document the agent then refuses.
 *
 * The write preserves the target's mode and ownership, because the file is
 * root-owned at 600 on a live node and a fresh temporary file is neither. It
 * also resolves the path first: a rename over a symlink replaces the link with
 * an ordinary file, and the configuration the agent actually reads would keep
 * the old bytes.
 *
 * Idempotent by reading before it writes — an installation that changes nothing
 * must not touch a file the wire agent watches, or every install would restart
 * somebody else's service to no purpose.
 */
export async function registerNodeObservationDeclaration(input: {
  nodeConfigFile: string;
  declarationPath: string;
  onRollback?: (action: () => Promise<void>) => void;
}): Promise<{ status: 'listed' | 'already-listed'; descriptors: string[] }> {
  const target = await realConfigPath(input.nodeConfigFile);
  const contents = await readFile(target, 'utf8').catch(
    (error: NodeJS.ErrnoException) => {
      throw new Error(
        `wire-node-configuration-unreadable: ${input.nodeConfigFile} (${error.code ?? error.message}). ` +
          'The node profile declares this file as the place its service declarations are listed, so ' +
          'the declaration would have been written and never loaded.',
      );
    },
  );
  let document: unknown;
  try {
    document = JSON.parse(contents);
  } catch (error) {
    throw new Error(
      `wire-node-configuration-unparseable: ${input.nodeConfigFile} (${String(error)}).`,
    );
  }
  const parsed = WireNodeConfigurationSchema.safeParse(document);
  if (!parsed.success)
    throw new Error(
      `wire-node-configuration-unexpected: ${input.nodeConfigFile} does not carry a services section ` +
        'shaped the way this installer can extend.',
    );
  const existing = parsed.data.services?.descriptors ?? [];
  if (existing.includes(input.declarationPath))
    return { status: 'already-listed', descriptors: [...existing] };
  const descriptors = [...existing, input.declarationPath];
  const next = configurationWithDescriptors(document, descriptors);
  await writeNodeServiceConfiguration({
    file: input.nodeConfigFile,
    target,
    previous: contents,
    next: `${JSON.stringify(next, null, 2)}\n`,
    ...(input.onRollback ? { onRollback: input.onRollback } : {}),
  });
  return { status: 'listed', descriptors };
}

/**
 * The inverse of listing: take this declaration file out of the wire configuration, and change nothing
 * else in it. Idempotent the same way — a file that is not listed is not written.
 */
export async function unregisterNodeServiceDeclaration(input: {
  nodeConfigFile: string;
  declarationPath: string;
  onRollback?: (action: () => Promise<void>) => void;
}): Promise<{ status: 'unlisted' | 'not-listed'; descriptors: string[] }> {
  const target = await realConfigPath(input.nodeConfigFile);
  const contents = await readFile(target, 'utf8').catch(
    (error: NodeJS.ErrnoException) => {
      throw new Error(
        `wire-node-configuration-unreadable: ${input.nodeConfigFile} (${error.code ?? error.message}).`,
      );
    },
  );
  let document: unknown;
  try {
    document = JSON.parse(contents);
  } catch (error) {
    throw new Error(
      `wire-node-configuration-unparseable: ${input.nodeConfigFile} (${String(error)}).`,
    );
  }
  const parsed = WireNodeConfigurationSchema.safeParse(document);
  if (!parsed.success)
    throw new Error(
      `wire-node-configuration-unexpected: ${input.nodeConfigFile} does not carry a services section ` +
        'shaped the way this installer can extend.',
    );
  const existing = parsed.data.services?.descriptors ?? [];
  if (!existing.includes(input.declarationPath))
    return { status: 'not-listed', descriptors: [...existing] };
  const descriptors = existing.filter((listed) => listed !== input.declarationPath);
  const next = configurationWithDescriptors(document, descriptors);
  await writeNodeServiceConfiguration({
    file: input.nodeConfigFile,
    target,
    previous: contents,
    next: `${JSON.stringify(next, null, 2)}\n`,
    ...(input.onRollback ? { onRollback: input.onRollback } : {}),
  });
  return { status: 'unlisted', descriptors };
}

async function realConfigPath(file: string): Promise<string> {
  return realpath(file).catch(() => file);
}
