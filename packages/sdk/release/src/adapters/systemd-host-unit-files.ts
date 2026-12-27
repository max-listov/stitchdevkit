import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isMissing } from '../../../src/fs-presence.ts';

const UNIT_FILE_MAX_BYTES = 1_048_576;

/** A symlinked unit path is no unit file: the read refuses to follow it. */
function isSymlinkRefusal(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ELOOP';
}

/** The bytes of a bounded regular unit file, or `null` when nothing (or only a link) is there. */
export async function readUnitFile(target: string): Promise<Uint8Array | null> {
  const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW).catch(
    (error: unknown) => {
      if (isMissing(error) || isSymlinkRefusal(error)) return null;
      throw error;
    },
  );
  if (!handle) return null;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > UNIT_FILE_MAX_BYTES) {
      throw new Error('systemd unit must be a bounded regular file');
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/** The journal namespace a unit file itself names, or null when it logs to the default journal. */
export function installedLogNamespace(contents: Uint8Array): string | null {
  const line = new TextDecoder()
    .decode(contents)
    .split('\n')
    .find((entry) => entry.startsWith('LogNamespace='));
  return line ? line.slice('LogNamespace='.length).trim() || null : null;
}

/** Whether installing `next` over `previous` changes the journal policy bytes. */
export function journalPolicyChanged(
  previous: Uint8Array | null | undefined,
  next: Uint8Array,
): boolean {
  return !previous || Buffer.compare(previous, next) !== 0;
}

/** Whether a freshly installed unit still has to be enabled. */
export function needsEnable(
  before: { state: string; previousContents: Uint8Array | null },
  contents: Uint8Array,
): boolean {
  return (
    before.state !== 'enabled' ||
    installSection(before.previousContents) !== installSection(contents)
  );
}

/** The `[Install]` section of a unit file, or `null` when it has none. */
export function installSection(contents: Uint8Array | null | undefined): string | null {
  if (!contents) return null;
  const lines = new TextDecoder().decode(contents).split('\n');
  const start = lines.findIndex((line) => line.trim() === '[Install]');
  if (start < 0) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^\s*\[.+\]\s*$/u.test(line));
  return (end < 0 ? rest : rest.slice(0, end))
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'))
    .join('\n');
}
