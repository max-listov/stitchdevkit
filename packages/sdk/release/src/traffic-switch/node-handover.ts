import { constants } from 'node:fs';
import { open, rename } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { syncDirectory } from '../../../src/sync-directory.ts';
import type { TrafficSwitchNodeLayout } from './node-layout.ts';
import {
  handoverRefusalAfter,
  type Systemctl,
  TrafficSwitchInstallRefusal,
  type TrafficSwitchJournal,
  type TrafficSwitchJournalMark,
} from './node-systemctl.ts';
import { type PriorFile, restorePriorFiles } from './node-update-guard.ts';

/**
 * How long an update waits for a deploy to return or a paused service to resume: the running
 * switch refuses to hand over meanwhile (`handover-busy`), and a pause holds requests for at most
 * its own ceiling (two minutes by default).
 */
export const TRAFFIC_SWITCH_BUSY_WAIT_MS = 150_000;

/** Flush an already-checked staged binary to disk before renaming it over the live binary. */
async function syncStagedBinary(stagedPath: string): Promise<void> {
  const handle = await open(stagedPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Mark the journal and put the new binary in place for one attempt. Nothing has asked the running
 * switch anything yet, so a failure here (a journal that cannot be read, a binary that cannot be
 * written) leaves it serving as it was: the binary is written whole or not at all, and the update is
 * refused as one that changed nothing, never rolled back by a restart of a switch that was fine.
 */
async function beforeTheReload(input: {
  layout: TrafficSwitchNodeLayout;
  bytes: Uint8Array;
  journal: TrafficSwitchJournal;
  stagedPath?: string | null;
}): Promise<TrafficSwitchJournalMark | null> {
  const service = `${input.layout.unit}.service`;
  try {
    /* Written whole or not at all: a failed rename leaves the binary that runs in place. */
    if (input.stagedPath) {
      const [mark] = await Promise.all([
        input.journal.mark(service),
        syncStagedBinary(input.stagedPath),
      ]);
      await rename(input.stagedPath, input.layout.binary);
      await syncDirectory(path.dirname(input.layout.binary));
      return mark;
    }
    const mark = await input.journal.mark(service);
    await writeFileAtomic(input.layout.binary, input.bytes, { mode: 0o755 });
    return mark;
  } catch (error) {
    if (error instanceof TrafficSwitchInstallRefusal) throw error;
    const cause = error instanceof Error ? error.message : String(error);
    throw new TrafficSwitchInstallRefusal(
      'traffic-switch-unchanged',
      `nothing was changed: the running switch keeps serving its binary, because the update could not prepare the handover (${cause})`,
      'Correct the cause and update again',
    );
  }
}

/**
 * Reload the service, which hands its sockets to `bytes`. The new binary is in place only for an
 * attempt: it is written just before `systemctl reload`, which starts it at once, and the update
 * watches it from there. A refused attempt puts the previous binary back at once, before the
 * journal is read and before any wait, so a running switch that falls while the update waits is
 * started again by systemd from the binary it ran, never from one nobody is watching.
 *
 * A switch busy with a deploy or a pause is asked again every second until `busyWaitMs` has
 * passed. When the successor does not come up, or the switch stays busy, the running switch keeps
 * serving and the update is refused with the switch's own refusal from the journal.
 */
export async function handOver(input: {
  layout: TrafficSwitchNodeLayout;
  systemctl: Systemctl;
  bytes: Uint8Array;
  previousBinary: Buffer | null;
  journal: TrafficSwitchJournal;
  busyWaitMs: number;
  stagedPath?: string | null;
}): Promise<void> {
  const service = `${input.layout.unit}.service`;
  const previous: PriorFile = {
    file: input.layout.binary,
    bytes: input.previousBinary,
    mode: 0o755,
  };
  const deadline = Date.now() + input.busyWaitMs;
  let stagedPath = input.stagedPath ?? null;
  for (;;) {
    const staged = stagedPath;
    stagedPath = null;
    const mark = await beforeTheReload({ ...input, stagedPath: staged });
    let failure: TrafficSwitchInstallRefusal;
    try {
      await input.systemctl(['reload-or-restart', service]);
      return;
    } catch (error) {
      await restorePriorFiles([previous]);
      if (!(error instanceof TrafficSwitchInstallRefusal)) throw error;
      failure = error;
    }
    const refusal = await handoverRefusalAfter(input.journal, service, mark);
    const busy = refusal?.code === 'handover-busy';
    if (busy && Date.now() < deadline) {
      // sleeps: the interval between two asks of a switch busy with a deploy or a pause.
      await Bun.sleep(1_000);
      continue;
    }
    throw new TrafficSwitchInstallRefusal(
      busy ? 'traffic-switch-busy' : 'traffic-switch-handover-failed',
      `${busy ? `the switch stayed busy for ${Math.round(input.busyWaitMs / 1000)} s` : 'the new switch did not take over'} and the running one keeps serving; the previous binary is back at ${input.layout.binary} (${refusal === null ? failure.message : `${refusal.code}: ${refusal.message}`})`,
      busy
        ? 'Let the deploy return or resume the paused service, then update again'
        : `Read journalctl -u ${service} for what the successor printed`,
    );
  }
}
