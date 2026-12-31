import {
  parseServiceDeclaration,
  type ServiceDeclaration,
  ServiceDeclarationSchema,
} from '@stitchwire/client/contracts';
import {
  PORTABLE_UNIX_SOCKET_PATH_MAX_BYTES,
  SHORTER_STATE_ROOT_HINT,
} from '../../system/unix-socket-path.ts';

/**
 * The one place a Wire service declaration is put together.
 *
 * The node's wire agent reads a declaration for every service this node serves, whoever published it:
 * an application's service through its policy, the node's own observation and runtime-owner doors, the
 * consumer-update authority. Each of them used to spell the same document out and each spelled the
 * caller's name with its own length; a rule the agent refuses then held in one publisher and not in the
 * next. Every publisher builds the document here, so what a caller may be and what a document is
 * lives once.
 *
 * The grammar of an endpoint path, a socket path, a caller and the per-service limits is not
 * written here. The agent parses every declaration it loads with `parseServiceDeclaration` of the
 * StitchWire client, so the finished document goes through that same function before anything is
 * written: the verdict is the agent's, with the agent's one-line reason, and a copy of its grammar here
 * would be one more rule to drift from it.
 */
export type WireServiceCaller = ServiceDeclaration['callers'][number];

/** A node that may call a service, as the agent's own declaration schema spells it. */
export const WireCallerSchema =
  ServiceDeclarationSchema.shape.callers.unwrap().element.shape.caller;

/** The agent's reason for a socket path that is too long names the field, not what to do; this adds it. */
function socketPathHint(detail: string, socketPath: string): string {
  return detail.startsWith('binding.socketPath:') &&
    socketPath.startsWith('/') &&
    Buffer.byteLength(socketPath) > PORTABLE_UNIX_SOCKET_PATH_MAX_BYTES
    ? `; ${SHORTER_STATE_ROOT_HINT}`
    : '';
}

export function wireDeclarationFile(input: {
  service: string;
  descriptorPath: string;
  socketPath: string;
  endpointPath: string;
  maxInflight: number;
  limits: { requestBytes: number; responseBytes: number; timeoutMs: number };
  /** What its streams may ask for, when the service has any that outlive or outgrow one answer. */
  streamLimits?: { responseBytes: number; lifetimeMs: number } | undefined;
  callers: readonly WireServiceCaller[];
}): ServiceDeclaration {
  const seen = new Set<string>();
  const callers: WireServiceCaller[] = [];
  for (const entry of input.callers) {
    const key = JSON.stringify([entry.caller, entry.scope]);
    if (seen.has(key))
      throw new Error(
        `wire-service-caller-duplicate: ${input.service} grants ${entry.caller} the same scope twice`,
      );
    seen.add(key);
    callers.push({ caller: entry.caller, scope: entry.scope });
  }
  const parsed = parseServiceDeclaration({
    binding: {
      service: input.service,
      descriptorPath: input.descriptorPath,
      socketPath: input.socketPath,
      endpointPath: input.endpointPath,
      maxInflight: input.maxInflight,
      limits: {
        requestBytes: input.limits.requestBytes,
        responseBytes: input.limits.responseBytes,
        timeoutMs: input.limits.timeoutMs,
      },
      ...(input.streamLimits ? { streamLimits: input.streamLimits } : {}),
    },
    callers,
  });
  if (!parsed.ok)
    throw new Error(
      `wire-declaration-refused: ${input.service} would not load on the node's wire agent: ${parsed.detail}${socketPathHint(parsed.detail, input.socketPath)}`,
    );
  return parsed.value;
}
