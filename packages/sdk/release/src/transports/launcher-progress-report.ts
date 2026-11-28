import type { LauncherObservation } from '../artifact/launcher-evidence.ts';
import { exitText, renderReleaseProgress } from '../progress/progress-render.ts';
import {
  activeReleaseProgress,
  progressText,
  type ReleaseProgressBody,
} from '../progress/progress-stream.ts';
import { stageLogProgress } from '../progress/stage-progress.ts';

/**
 * What the operator has been told about one direct release so far.
 *
 * It prints each event once, as the node hands it over, and remembers the last
 * command of every stage, so the verdict line names the stage the engine
 * stopped at and what it last ran there — a failed release still cleans up
 * afterwards, and the last line of its log is not where it failed. An
 * observation that brings no new event prints nothing.
 */
export class LauncherProgressReport {
  cursor = 0;
  private stage: string | null = null;
  private readonly commands = new Map<string, string>();

  constructor(private readonly write: (line: string) => void) {}

  /** Print what the observation adds; true when the node has more to hand over. */
  take(observation: LauncherObservation): boolean {
    const progress = observation.progress;
    if (!progress) return false;
    for (const event of progress.events) {
      if (event.stage !== null) this.stage = event.stage;
      if (
        event.stage !== null &&
        (event.type === 'command-start' || event.type === 'command-finish')
      )
        this.commands.set(
          event.stage,
          progressText(
            `${event.type === 'command-start' ? 'still running' : exitText(event.exitCode)}: ${event.text}`,
          ),
        );
      const body = stageLogProgress(event);
      activeReleaseProgress()?.record(body);
      const line = renderReleaseProgress(body);
      if (line !== null) this.write(line);
    }
    if (progress.skippedLines > 0)
      this.write(`  (${progress.skippedLines} unreadable stage log line(s) skipped)`);
    this.cursor = progress.cursor;
    return progress.more;
  }

  /**
   * The verdict: the stage the engine stopped at and the last command it ran there, recorded in
   * the stream the moment it is known and printed from that record, so the stream says when the
   * operator learned it, before the operator's own work after it (the producer's cleanup, the end
   * of the attempt).
   */
  final(
    outcome: 'verified' | 'failed',
    verdict: string,
    observation: LauncherObservation | null,
  ): void {
    /*
     * A run the engine refused before admitting it has no stage to name: its refusal, with its code
     * and the command that clears it, is a line of its own before the verdict.
     */
    const refusal = observation?.engine === null ? observation.launcher.refusal : null;
    if (outcome === 'failed' && refusal) {
      const failure: ReleaseProgressBody = {
        kind: 'failure',
        stage: null,
        message: progressText(`refused before admission: ${refusal.detail}`),
      };
      activeReleaseProgress()?.record(failure);
      const line = renderReleaseProgress(failure);
      if (line !== null) this.write(line);
    }
    const stage = observation?.engine?.stage ?? this.stage ?? null;
    const last = stage === null ? undefined : this.commands.get(stage);
    const finishedAt = observation?.engine?.finishedAt;
    const observedAt = observation?.observedAt;
    const body: ReleaseProgressBody = {
      kind: 'verdict',
      outcome,
      line: progressText(verdict),
      stage,
      lastCommand: last ?? null,
      nodeLagMs:
        finishedAt && observedAt
          ? Math.max(0, Date.parse(observedAt) - Date.parse(finishedAt))
          : null,
    };
    activeReleaseProgress()?.record(body);
    const line = renderReleaseProgress(body);
    if (line !== null) this.write(line);
  }
}
