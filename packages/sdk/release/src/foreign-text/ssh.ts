/*
 * What `ssh` (and the `rsync`/remote `cat` it carries) says when a transfer cannot happen.
 *
 * These tools report a failure only as prose on stderr, with no code this repository could
 * branch on, so the prose is read in exactly one place. A caller asks `parseSshFailure` and
 * gets a closed set of kinds or `null` for "no recognised reason"; it never matches the text
 * itself. `null` is not "fine": the caller reports its own generic failure with the text as
 * the cause.
 */

export type SshFailure =
  | 'authentication'
  | 'host-key'
  | 'unreachable'
  | 'remote-path-missing';

/**
 * The first reason ssh gave, in the order a connection fails: the key or password is refused,
 * then the host identity is refused, then the host cannot be reached, then the remote path
 * is not there.
 */
export function parseSshFailure(stderr: string): SshFailure | null {
  if (/Permission denied|Authentication failed/i.test(stderr)) return 'authentication';
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(stderr))
    return 'host-key';
  if (
    /Could not resolve hostname|Connection refused|No route to host|Connection timed out/i.test(
      stderr,
    )
  )
    return 'unreachable';
  if (/No such file|link_stat.*failed/i.test(stderr)) return 'remote-path-missing';
  return null;
}
