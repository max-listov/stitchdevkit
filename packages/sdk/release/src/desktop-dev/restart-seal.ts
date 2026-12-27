import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  fchmodSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { isProcessRunning } from 'stitchkit/process';
import { z } from 'zod';
import {
  isMissing,
  readdirOrEmptySync,
  readTextOrNullSync,
} from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { errnoCodeOf } from '../../../src/os-errno.ts';
import { UtcInstantSchema } from '../../../src/wire-primitives.ts';

/** Maximum lifetime of a single restart seal when its holder stays alive without unsealing. */
export const RESTART_SEAL_TTL_MS = 5 * 60 * 1_000;

export const RestartSealSchema = z.strictObject({
  holder: z.number().int().positive(),
  until: UtcInstantSchema,
});
export type RestartSeal = z.infer<typeof RestartSealSchema>;

const SEAL_FILE_PATTERN = /^(\d+)\.json$/u;

/** Create `directory` and missing parents top-down with exact mode `0o700`, surviving strict umask. */
export function ensurePrivateDirSync(directory: string): void {
  const resolved = path.resolve(directory);
  try {
    mkdirSync(resolved, { mode: 0o700 });
    chmodSync(resolved, 0o700);
    return;
  } catch (error) {
    const code = errnoCodeOf(error);
    if (code === 'EEXIST') {
      if (statSync(resolved).isDirectory()) return;
      throw error;
    }
    if (!isMissing(error)) throw error;
  }
  const parent = path.dirname(resolved);
  if (parent === resolved) {
    mkdirSync(resolved, { mode: 0o700 });
    chmodSync(resolved, 0o700);
    return;
  }
  ensurePrivateDirSync(parent);
  try {
    mkdirSync(resolved, { mode: 0o700 });
    chmodSync(resolved, 0o700);
  } catch (error) {
    if (errnoCodeOf(error) === 'EEXIST' && statSync(resolved).isDirectory()) return;
    throw error;
  }
}

function readSealFile(file: string, expectedHolder: number): RestartSeal | null {
  const text = readTextOrNullSync(file);
  if (text === null) return null;
  const parsed = RestartSealSchema.safeParse(parseJsonOrNull(text));
  if (!parsed.success) {
    throw new Error(`${file} is not a valid restart seal`);
  }
  if (parsed.data.holder !== expectedHolder) {
    throw new Error(
      `${file} is not a valid restart seal: filename holder ${expectedHolder} disagrees with payload holder ${parsed.data.holder}`,
    );
  }
  return parsed.data;
}

export interface ReadRestartSealsOptions {
  readonly now?: number;
  readonly alive?: (pid: number) => boolean;
}

/** Active seals in `sealDirectory`: holder is still alive and `until` is in the future. */
export function readActiveRestartSeals(
  sealDirectory: string,
  options: ReadRestartSealsOptions = {},
): RestartSeal[] {
  const now = options.now ?? Date.now();
  const alive = options.alive ?? isProcessRunning;
  const seals: RestartSeal[] = [];
  for (const name of readdirOrEmptySync(sealDirectory)) {
    const match = SEAL_FILE_PATTERN.exec(name);
    if (!match) continue;
    const seal = readSealFile(path.join(sealDirectory, name), Number(match[1]));
    if (seal !== null && Date.parse(seal.until) > now && alive(seal.holder)) {
      seals.push(seal);
    }
  }
  return seals;
}

export interface PlaceRestartSealOptions {
  readonly now?: number;
  readonly ttlMs?: number;
  readonly alive?: (pid: number) => boolean;
}

/**
 * Atomically place a restart seal for `holder` (`<holder>.json`) and prune expired or dead-holder
 * seal files in a single pass without deleting live competitor seals or stranding own seal.
 */
export function placeRestartSeal(
  sealDirectory: string,
  holder: number,
  options: PlaceRestartSealOptions = {},
): RestartSeal {
  const now = options.now ?? Date.now();
  const ttlMs = options.ttlMs ?? RESTART_SEAL_TTL_MS;
  const alive = options.alive ?? isProcessRunning;
  const seal: RestartSeal = RestartSealSchema.parse({
    holder,
    until: new Date(now + ttlMs).toISOString(),
  });
  ensurePrivateDirSync(sealDirectory);
  const temporary = path.join(sealDirectory, `.${holder}-${randomUUID()}.tmp`);
  const target = path.join(sealDirectory, `${holder}.json`);
  let fd: number | null = null;
  try {
    fd = openSync(temporary, 'wx', 0o600);
    fchmodSync(fd, 0o600);
    writeFileSync(fd, `${JSON.stringify(seal)}\n`);
    closeSync(fd);
    fd = null;
    renameSync(temporary, target);
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // tolerates: best-effort fd cleanup before rethrowing seal write error.
      }
    }
    try {
      rmSync(temporary, { force: true });
    } catch {
      // tolerates: best-effort temp seal cleanup before rethrowing seal write error.
    }
    throw error;
  }
  const ownName = `${holder}.json`;
  for (const name of readdirOrEmptySync(sealDirectory)) {
    if (name === ownName) continue;
    const match = SEAL_FILE_PATTERN.exec(name);
    if (!match) continue;
    const file = path.join(sealDirectory, name);
    try {
      const sibling = readSealFile(file, Number(match[1]));
      if (
        sibling !== null &&
        (Date.parse(sibling.until) <= now || !alive(sibling.holder))
      ) {
        rmSync(file, { force: true });
      }
    } catch {
      // tolerates: skip corrupt/mismatched sibling seal or transient pruning error so own seal is never stranded.
    }
  }
  return seal;
}

/** Lift the restart seal for `holder`; removing an already-absent seal is a no-op. */
export function liftRestartSeal(sealDirectory: string, holder: number): void {
  rmSync(path.join(sealDirectory, `${holder}.json`), { force: true });
}
