import { z } from 'zod';

const PosixNameSchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]*$/);

/**
 * An account or a group, other than the deployment's own units, that reads the files of its
 * releases: the node's web server serving a site or an application's static part from the release
 * tree is the case this exists for.
 *
 * A reader is let across the runtime root and nothing more (`--x` in its POSIX ACL). That is the
 * whole of what it needs — the release tree inside is readable to every account that reaches it —
 * and it stops at `state`, which admits only the units' group: a reader of the code is not a
 * reader of the secrets.
 */
export const DeploymentReaderSchema = z.union([
  z.strictObject({ user: PosixNameSchema }),
  z.strictObject({ group: PosixNameSchema }),
]);
export type DeploymentReader = z.infer<typeof DeploymentReaderSchema>;

/** The ACL entry that lets `reader` across a directory and no further. */
export function deploymentReaderAclEntry(reader: DeploymentReader): string {
  return 'user' in reader ? `user:${reader.user}:--x` : `group:${reader.group}:--x`;
}
