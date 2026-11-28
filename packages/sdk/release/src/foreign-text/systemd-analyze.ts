/*
 * What `systemd-analyze verify` says about a unit file it could not accept.
 *
 * The tool exits zero even when it warns about a unit it can still load, so the exit code
 * cannot separate "this unit is usable" from "systemd's own parser rejected it". The refusals
 * that mean the second are printed on stderr, one per line, in a small fixed vocabulary (a
 * relative path where an absolute one is required, a setting it cannot parse, a fatal error).
 * Warnings about a missing dependency, an unknown but ignorable key, or a unit that is merely
 * not installed are not rejections. This is the only place that reads that text.
 */

type SystemdAnalyzeVerdict = 'parser-rejected';

/** `parser-rejected` when systemd's parser refused the unit; `null` for a clean run or a warning that does not stop the unit loading. */
export function parseSystemdAnalyzeVerify(stderr: string): SystemdAnalyzeVerdict | null {
  return /path is not absolute|fatal error|bad unit file setting|failed to parse|invalid argument/iu.test(
    stderr,
  )
    ? 'parser-rejected'
    : null;
}
