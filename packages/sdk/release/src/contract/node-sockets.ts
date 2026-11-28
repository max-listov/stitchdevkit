import { z } from 'zod';

/**
 * The node-owned sockets a managed application may be allowed to reach.
 *
 * A managed unit retains `ProtectSystem=strict`. The project names a capability,
 * never a host path; only the node answers with its binding. Socket paths are
 * authorization evidence, never mandatory inode mounts. Filesystem mount policy is
 * separate from socket authorization: AF_UNIX connect requires suitable DAC
 * permissions but does not require a writable mount.
 */
export const NodeSocketCapabilitySchema = z.enum(['project-metrics'], {
  error: (issue) =>
    issue.input === 'node-worker-caller'
      ? 'node-worker-caller was removed in 0.239.1. A managed application no longer calls the controller: it serves a Wire service and the controller calls it. Delete the capability from nodeSockets.'
      : undefined,
});
export type NodeSocketCapability = z.infer<typeof NodeSocketCapabilitySchema>;

/**
 * What a node offers, by capability: an absolute path to the socket it owns.
 *
 * Partial, because a node offers what it has. `z.record` over an enum key is
 * exhaustive in this version of zod, so the map demanded a path for every
 * capability that exists — a profile declaring `"sockets": {}` was already
 * rejected, and the day a second capability is added every profile on every
 * node would have become unparseable at once. An unparseable profile is not a
 * small failure here: installation reads the installed profile to carry the
 * operator's sections forward, so a profile it cannot parse is a profile it
 * rebuilds from scratch — which is exactly the erasure this contract exists to
 * stop.
 */
export const NodeSocketGrantsSchema = z.partialRecord(
  NodeSocketCapabilitySchema,
  z.string().refine((value) => value.startsWith('/'), {
    error: 'node socket path must be absolute',
  }),
);
export type NodeSocketGrants = z.infer<typeof NodeSocketGrantsSchema>;

/**
 * The paths a declaration asks for, or a refusal naming what went wrong.
 *
 * Three answers, not two, and the third is the one that cost a release. A node
 * that offers no socket for a declared capability and a caller that never asked
 * the node at all are different failures with different fixes, and collapsing
 * them into one message sent a consumer looking for a missing socket that was
 * there all along — the grant had simply not been resolved on that code path.
 * So `unresolved` names the caller and `missing` names the node.
 *
 * Fail-closed in both directions a caller can get wrong: a capability the node
 * does not offer is refused by name, and a capability the node offers but the
 * project never declared is not granted. A declared capability that resolves to
 * nothing must not become a runtime failure inside the sandbox — from there it
 * looks like a bug in the application.
 */
export function resolveNodeSocketPaths(input: {
  declared: readonly NodeSocketCapability[];
  grants: NodeSocketGrants | undefined;
}):
  | { status: 'resolved'; paths: string[] }
  | { status: 'missing'; missing: string[]; offered: string[] }
  | { status: 'unresolved'; declared: string[] } {
  const declared = [...new Set(input.declared)].sort();
  if (declared.length === 0) return { status: 'resolved', paths: [] };
  if (!input.grants) return { status: 'unresolved', declared };
  const missing = declared.filter((capability) => !input.grants?.[capability]);
  if (missing.length > 0) {
    /* What the node does offer, because none at all is a different situation. */
    return { status: 'missing', missing, offered: Object.keys(input.grants).sort() };
  }
  return {
    status: 'resolved',
    paths: declared.map((capability) => {
      const target = input.grants?.[capability];
      if (!target) throw new Error(`Unresolved node socket capability: ${capability}`);
      return target;
    }),
  };
}

/**
 * The refusal for a capability the node's profile does not answer.
 *
 * It used to say the node *declares* no socket for it, which is a claim about
 * what the operator did and one this code cannot make. The distinction is not
 * pedantic: surface installations before the profile became a preserved
 * document rebuilt it from the flags of one command and deleted every operator
 * section the command had no flag for, so a declaration that was made could
 * arrive here looking exactly like one that never was. Measured cost of the
 * ambiguity on a live node: the same declaration written twice in one evening,
 * the first loss diagnosed as forgetfulness.
 *
 * So the message states what is observable — the profile offers no path for
 * this capability, and here is what it does offer — and names the deletion as a
 * possibility only when the profile offers nothing at all, which is the shape
 * an erased section leaves behind.
 */
export function describeMissingNodeSockets(
  missing: readonly string[],
  offered: readonly string[] = [],
): string {
  return (
    `node-socket-capability-unavailable: ${missing.join(', ')}. ` +
    'The node profile offers no path for it, so the managed unit would start inside a sandbox ' +
    'that silently blocks the connection. ' +
    (offered.length > 0
      ? `The profile does offer: ${offered.join(', ')}. `
      : 'The profile offers no sockets at all — if this node was declared one before, check ' +
        'whether a surface installation older than the preserved-profile contract deleted the ' +
        'declaration rather than assuming it was never written. ') +
    'Declare the socket in the node profile, or remove the capability from the application ' +
    'declaration.'
  );
}

/**
 * The refusal for a project whose grants were never resolved.
 *
 * It blames the release rather than the node on purpose: nothing about the
 * declaration or the profile is wrong here, and the message that used to appear
 * said the opposite.
 */
export function describeUnresolvedNodeSockets(declared: readonly string[]): string {
  return (
    `node-socket-grants-unresolved: ${declared.join(', ')}. ` +
    'This release never asked the node what those capabilities resolve to, so the unit cannot ' +
    'be rendered. Nothing is wrong with the declaration or with the node profile: the release ' +
    'path itself has to resolve the grants onto the project before anything renders a unit.'
  );
}
