import { runStageCommand } from '../engine/command.ts';

interface PosixPasswdEntry {
  name: string;
  uid: number;
  gid: number;
  home: string;
  shell: string;
}

interface PosixGroupEntry {
  name: string;
  gid: number;
  members: string[];
}

function assertLookupKey(kind: 'passwd' | 'group', key: string | number): string {
  if (typeof key === 'number') {
    if (!Number.isSafeInteger(key) || key < 0) {
      throw new Error(`os-identity-${kind}-invalid-key: ${String(key)}`);
    }
    return String(key);
  }
  if (key.length === 0 || /[\0\r\n:]/.test(key)) {
    throw new Error(`os-identity-${kind}-invalid-key: ${key}`);
  }
  return key;
}

function parseNonNegativeId(value: string, label: string, key: string): number {
  if (!/^\d+$/.test(value)) {
    throw new Error(`os-identity-invalid-${label}: ${key}`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`os-identity-invalid-${label}: ${key}`);
  }
  return parsed;
}

async function queryGetent(database: 'passwd' | 'group', key: string): Promise<string[]> {
  const result = await runStageCommand({
    command: 'getent',
    args: [database, '--', key],
    cwd: '/',
    pathPolicy: 'bounded-system',
    env: {},
    envPolicy: 'declared-only',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 64 * 1024 }, exit: 'require-zero' },
    timeoutMs: 30_000,
  });
  const lines = result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length !== 1) {
    throw new Error(`os-identity-${database}-unavailable: ${key}`);
  }
  const entry = lines[0];
  if (!entry) {
    throw new Error(`os-identity-${database}-unavailable: ${key}`);
  }
  return entry.split(':');
}

/** Fail-closed POSIX passwd lookup by account name or numeric uid via `getent passwd`. */
export async function lookupPosixPasswd(key: string | number): Promise<PosixPasswdEntry> {
  const normalized = assertLookupKey('passwd', key);
  const fields = await queryGetent('passwd', normalized);
  if (fields.length !== 7) {
    throw new Error(`os-identity-passwd-malformed: ${normalized}`);
  }
  const [name, , uidText, gidText, , home, shell] = fields;
  if (
    !name ||
    uidText === undefined ||
    gidText === undefined ||
    home === undefined ||
    shell === undefined
  ) {
    throw new Error(`os-identity-passwd-malformed: ${normalized}`);
  }
  const uid = parseNonNegativeId(uidText, 'uid', normalized);
  const gid = parseNonNegativeId(gidText, 'gid', normalized);
  if (typeof key === 'number' ? uid !== key : name !== key) {
    throw new Error(`os-identity-passwd-mismatch: ${normalized}`);
  }
  return { name, uid, gid, home, shell };
}

/** Fail-closed POSIX group lookup by group name or numeric gid via `getent group`. */
export async function lookupPosixGroup(key: string | number): Promise<PosixGroupEntry> {
  const normalized = assertLookupKey('group', key);
  const fields = await queryGetent('group', normalized);
  if (fields.length !== 4) {
    throw new Error(`os-identity-group-malformed: ${normalized}`);
  }
  const [name, , gidText, membersText] = fields;
  if (!name || gidText === undefined || membersText === undefined) {
    throw new Error(`os-identity-group-malformed: ${normalized}`);
  }
  const gid = parseNonNegativeId(gidText, 'gid', normalized);
  if (typeof key === 'number' ? gid !== key : name !== key) {
    throw new Error(`os-identity-group-mismatch: ${normalized}`);
  }
  return {
    name,
    gid,
    members: membersText.length > 0 ? membersText.split(',') : [],
  };
}

/** Resolve an explicit POSIX user and group pair to numeric uid/gid, failing closed on absence. */
export async function resolvePosixOwner(
  user: string,
  group: string,
): Promise<{ uid: number; gid: number }> {
  const [passwd, groupEntry] = await Promise.all([
    lookupPosixPasswd(user),
    lookupPosixGroup(group),
  ]);
  return { uid: passwd.uid, gid: groupEntry.gid };
}
