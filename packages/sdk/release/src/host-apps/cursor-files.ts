import { stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import {
  ignoreMissing,
  orNullWhenAbsent,
  readdirOrEmpty,
} from '../../../src/fs-presence.ts';

/**
 * Delete opaque-cursor files that are past their life, judging each one by the age of its own
 * directory entry.
 *
 * A cursor is created once with `O_EXCL` and never rewritten, so the entry's modification time is
 * its issuance and the `expiresAt` stored inside is that time plus a constant. Reading the file to
 * learn it costs a decode and a schema check per cursor per issue — measured on a production node,
 * ten thousand of them, 87% of the reader service's CPU. An entry's age is one `stat`, and the
 * whole pass is stat-only.
 *
 * A file whose content is corrupt or oversized is an entry like any other here: it counts against
 * the cap and leaves with its age.
 */
export async function pruneCursorFiles(input: {
  directory: string;
  /** The file names this store owns, so a stranger in the directory is left alone. */
  namePattern: RegExp;
  nowMs: number;
  lifetimeMs: number;
  tombstoneMs: number;
  maximumFiles: number;
  label: string;
}): Promise<void> {
  const names = (await readdirOrEmpty(input.directory)).filter((name) =>
    input.namePattern.test(name),
  );
  const retained: Array<{ name: string; issuedAtMs: number }> = [];
  for (const name of names) {
    const entry = await orNullWhenAbsent(() => stat(path.join(input.directory, name)));
    if (!entry?.isFile()) continue;
    const issuedAtMs = entry.mtimeMs;
    if (issuedAtMs + input.lifetimeMs + input.tombstoneMs < input.nowMs) {
      await unlink(path.join(input.directory, name)).catch(ignoreMissing(input.label));
    } else retained.push({ name, issuedAtMs });
  }
  retained.sort(
    (left, right) =>
      left.issuedAtMs - right.issuedAtMs || left.name.localeCompare(right.name),
  );
  for (const entry of retained.slice(
    0,
    Math.max(0, retained.length - input.maximumFiles),
  )) {
    await unlink(path.join(input.directory, entry.name)).catch(
      ignoreMissing(input.label),
    );
  }
}
