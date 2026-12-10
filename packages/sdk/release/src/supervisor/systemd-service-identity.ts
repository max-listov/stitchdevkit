/** The account a unit file runs its service as. */
const POSIX_IDENTITY_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;

/**
 * `User=` and `Group=` of a unit file's one `[Service]` section: a DEV stand's or a release's.
 * Rejects duplicate `[Service]` sections, trailing `\` line continuations, lines without `=`,
 * duplicate `User`/`Group` keys, or invalid POSIX identity syntax while permitting repeated
 * keys such as `Environment=` and `EnvironmentFile=`.
 */
export function parseSystemdServiceIdentity(
  contents: string | Uint8Array,
): { user: string; group: string } | null {
  const text =
    typeof contents === 'string'
      ? contents
      : new TextDecoder('utf-8', { fatal: false }).decode(contents);
  let insideService = false;
  let sawService = false;
  let user: string | undefined;
  let group: string | undefined;

  for (const rawLine of text.split('\n')) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#') || trimmed.startsWith(';')) {
      continue;
    }
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      if (trimmed === '[Service]') {
        if (sawService) return null;
        sawService = true;
        insideService = true;
      } else {
        insideService = false;
      }
      continue;
    }
    if (!insideService) continue;
    if (rawLine.replace(/\r$/, '').endsWith('\\')) return null;
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex < 1) return null;
    const key = trimmed.slice(0, eqIndex).trim();
    const value = trimmed.slice(eqIndex + 1).trim();
    if (key === 'User') {
      if (user !== undefined) return null;
      user = value;
    } else if (key === 'Group') {
      if (group !== undefined) return null;
      group = value;
    }
  }
  if (!sawService || user === undefined || group === undefined) return null;
  if (
    !POSIX_IDENTITY_PATTERN.test(user) ||
    user.includes('..') ||
    !POSIX_IDENTITY_PATTERN.test(group) ||
    group.includes('..')
  ) {
    return null;
  }
  return { user, group };
}
