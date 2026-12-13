import { z } from 'zod';
import { CodedError } from '../../../src/coded-error.ts';

/**
 * The node-owned directories a managed application may be allowed to write.
 *
 * The same boundary as node sockets, for a directory the node shares between
 * services: a local Telegram Bot API server keeps the files it downloads under
 * one directory, and a bot that works on those files deletes each one when it
 * is done. Inside a managed unit everything outside the state root is read-only,
 * so the delete fails unless granted. A project names the capability, the node
 * answers with the path, and the unit gains one `ReadWritePaths` entry — never
 * a path taken from a declaration.
 */
export const NodeDirectoryCapabilitySchema = z.enum(['telegram-bot-api-files']);
export type NodeDirectoryCapability = z.infer<typeof NodeDirectoryCapabilitySchema>;

/** What a node offers, by capability. Partial for the reason socket grants are. */
export const NodeDirectoryGrantsSchema = z.partialRecord(
  NodeDirectoryCapabilitySchema,
  z.string().refine((value) => value.startsWith('/'), {
    error: 'node directory path must be absolute',
  }),
);
export type NodeDirectoryGrants = z.infer<typeof NodeDirectoryGrantsSchema>;

/**
 * The paths a declaration asks for, or a refusal naming what went wrong: the
 * node offers no path for a capability (`missing`), or the release never asked
 * the node (`unresolved`). A capability the node offers and the project did not
 * declare is not granted.
 */
export function resolveNodeDirectoryPaths(input: {
  declared: readonly NodeDirectoryCapability[];
  grants: NodeDirectoryGrants | undefined;
}):
  | { status: 'resolved'; paths: string[] }
  | { status: 'missing'; missing: string[]; offered: string[] }
  | { status: 'unresolved'; declared: string[] } {
  const declared = [...new Set(input.declared)].sort();
  if (declared.length === 0) return { status: 'resolved', paths: [] };
  if (!input.grants) return { status: 'unresolved', declared };
  const paths: string[] = [];
  const missing: string[] = [];
  for (const capability of declared) {
    const target = input.grants[capability];
    if (target) paths.push(target);
    else missing.push(capability);
  }
  if (missing.length > 0) {
    return { status: 'missing', missing, offered: Object.keys(input.grants).sort() };
  }
  return { status: 'resolved', paths };
}

/**
 * Why a unit's node directory cannot be given to it: the node has no path for the capability, the
 * path is not there, the account the unit runs as is not on the node, or that account cannot enter
 * the directory. The node answers it with this code, and whoever asked branches on the code.
 */
const NodeDirectoryRefusalCodeSchema = z.enum([
  'node-directory-profile-unavailable',
  'node-directory-capability-unavailable',
  'node-directory-absent',
  'node-directory-account-unknown',
  'node-directory-unreachable',
]);

type NodeDirectoryRefusalCode = z.infer<typeof NodeDirectoryRefusalCodeSchema>;

export class NodeDirectoryRefusal extends CodedError<NodeDirectoryRefusalCode> {}

/** Whether a code a node refused with is one of these: the release would be refused the same way. */
export function isNodeDirectoryRefusal(code: string | null): boolean {
  return NodeDirectoryRefusalCodeSchema.safeParse(code).success;
}

export function describeMissingNodeDirectories(
  missing: readonly string[],
  offered: readonly string[] = [],
): string {
  return (
    `node-directory-capability-unavailable: ${missing.join(', ')}. ` +
    'The node profile offers no path for it, so the managed unit would start with that ' +
    'directory read-only. ' +
    (offered.length > 0
      ? `The profile does offer: ${offered.join(', ')}. `
      : 'The profile offers no directories at all. ') +
    'Declare the directory in the node profile, or remove the capability from the ' +
    'application declaration.'
  );
}

export function describeUnresolvedNodeDirectories(declared: readonly string[]): string {
  return (
    `node-directory-grants-unresolved: ${declared.join(', ')}. ` +
    'This release never asked the node what those capabilities resolve to, so the unit ' +
    'cannot be rendered.'
  );
}
