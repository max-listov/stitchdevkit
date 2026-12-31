import { extractWireServiceError } from '@stitchwire/client';

/**
 * The Wire nodes among `visibleNodes` that can be the machine `originHost` labels: the node id
 * equals the host, or is one of its dash-separated words, ignoring case (`ALPHA` → `alpha`).
 */
function nodesOfHost(originHost: string, visibleNodes: readonly string[]): string[] {
  const words = originHost.toLowerCase().split('-');
  return visibleNodes.filter(
    (node) =>
      node.toLowerCase() === originHost.toLowerCase() ||
      words.includes(node.toLowerCase()),
  );
}

/**
 * What an operator needs when the issuer of a consumer update refuses the call.
 *
 * A node this machine sees that does not offer the consumer-update authority service answers
 * `unsupported`: the call was allowed and nothing was dispatched, so the node exists and is the
 * wrong one. The refusal says so, and names the nodes of the host this machine takes its releases
 * from when its origin replica labels one.
 *
 * `--issuer` names a node on the Wire, which is not the node name of the DevKit profile; a
 * machine can carry both, with different spellings. The Wire answers a policy refusal the same
 * way for a node that does not exist and for a node the caller has no grant for, so it cannot
 * say which of the two this was. This machine can: its own agent reports the nodes it sees and
 * its own node, and an issuer that is neither is a name the Wire does not know here. A policy
 * refusal for a node this machine does see stays what it is.
 */
export function issuerRefusalDetail(
  cause: unknown,
  input: {
    issuer: string;
    selfNode: string;
    visibleNodes: readonly string[];
    /** The host the origin replica of this machine labels as its source, when it labels one. */
    originHost?: string | null;
  },
): string | null {
  /* By its shape, so an error of another installed copy of the client is known too. */
  const failure = extractWireServiceError(cause)?.outcome;
  if (failure?.code === 'unsupported' && failure.refusal === 'none') {
    const origin = input.originHost ?? null;
    const issuing = origin === null ? [] : nodesOfHost(origin, input.visibleNodes);
    return `consumer-update-issuer-without-authority: "${input.issuer}" is a Wire node but offers no consumer-update authority service, so it cannot issue this update. ${
      origin === null
        ? 'This machine names no origin host'
        : `This machine takes its releases from "${origin}"`
    }${
      issuing.length > 0
        ? `, whose Wire node here is ${issuing.map((node) => `"${node}"`).join(' or ')}: pass it as --issuer`
        : `; the Wire nodes it sees: ${[...new Set(input.visibleNodes)].sort().join(', ')}. Pass the one that serves the origin as --issuer`
    }`;
  }
  if (failure?.code !== 'denied' || failure.refusal !== 'policy') return null;
  if (input.issuer === input.selfNode || input.visibleNodes.includes(input.issuer))
    return null;
  const nodes = [...new Set([input.selfNode, ...input.visibleNodes])].sort();
  return `consumer-update-issuer-unknown: "${input.issuer}" is not a Wire node this machine sees. --issuer takes a Wire node id, not a DevKit node name; this machine is "${input.selfNode}", the Wire nodes it sees: ${nodes.join(', ')}`;
}
