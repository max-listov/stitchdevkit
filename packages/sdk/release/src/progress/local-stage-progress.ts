import path from 'node:path';
import { ManagedFileError } from 'stitchkit/files';
import { createPathWatch } from '../../../src/path-watch.ts';
import { readLauncherJson } from '../artifact/launcher-evidence-storage.ts';
import { readLauncherProgress } from '../artifact/launcher-progress.ts';
import { parseCorrelatedReleaseInvocationPointer } from '../engine/attempt.ts';
import type { ReleaseProgress } from './progress-stream.ts';
import { stageLogProgress } from './stage-progress.ts';

/**
 * The stage log of a release this host runs itself, carried into the operator's stream.
 *
 * A `--local` release runs its launcher as a child whose output is already the
 * operator's terminal, so its entries are recorded and not printed again. They
 * are read the way a node hands them to a remote operator — the invocation's
 * pointer names the attempt's log, read by byte cursor — so a local and a
 * direct release produce the same events from the same records.
 */
export class LocalStageProgress {
  private cursor = 0;
  private reading: Promise<void> = Promise.resolve();
  private failure: unknown = null;
  /** A reading that has not begun yet takes every entry written before it. */
  private isDue = false;
  private readonly watch = createPathWatch(() => this.due());

  constructor(
    private readonly progress: ReleaseProgress,
    private readonly runtimeRoot: string,
    private readonly invocationId: string,
    private readonly sha: string,
  ) {
    void this.watch.failed.then((error) => this.lose(error));
    this.due();
  }

  private due(): void {
    if (this.isDue) return;
    this.isDue = true;
    this.reading = this.reading.then(async () => {
      this.isDue = false;
      await this.carry();
    });
  }

  private pointerFile(): string {
    return path.join(
      this.runtimeRoot,
      'state/runtime/invocations',
      `${this.invocationId}.json`,
    );
  }

  private async logFile(): Promise<string | null> {
    try {
      const pointer = parseCorrelatedReleaseInvocationPointer(
        await readLauncherJson(this.pointerFile()),
        { invocationId: this.invocationId, sha: this.sha },
      );
      return path.join(this.runtimeRoot, 'state/runtime/attempts', pointer.logFile);
    } catch (error) {
      if (error instanceof ManagedFileError && error.code === 'FILE_NOT_FOUND')
        return null;
      throw error;
    }
  }

  private async read(): Promise<void> {
    await this.watch.update([{ path: this.pointerFile() }]);
    const file = await this.logFile();
    if (file === null) return;
    await this.watch.update([{ path: this.pointerFile() }, { path: file }]);
    for (;;) {
      const window = await readLauncherProgress(file, this.cursor);
      /*
       * The launcher's own output is the operator's terminal already, so its events are recorded,
       * not printed again — except steps, which the engine names in its log and prints nowhere.
       */
      for (const event of window.events) {
        const body = stageLogProgress(event);
        if (body.kind === 'step.started' || body.kind === 'step.finished')
          this.progress.emit(body);
        else this.progress.record(body);
      }
      this.cursor = window.cursor;
      if (!window.more) return;
    }
  }

  /**
   * One read, fail-open: the stream observes the release and never decides it, so
   * an unreadable log is said once on stderr and the release goes on.
   */
  private async carry(): Promise<void> {
    if (this.failure !== null) return;
    try {
      await this.read();
    } catch (error) {
      // tolerates: an unreadable stage log; the release's verdict comes from its result, and the miss is reported below.
      this.lose(error);
    }
  }

  private lose(error: unknown): void {
    if (this.failure !== null) return;
    this.failure = error;
    console.error(
      `⚠ release progress: the stage log could not be read: ${String(error)}`,
    );
  }

  /** Stop listening and carry over every entry the release wrote. */
  async finish(): Promise<void> {
    await this.reading;
    await this.carry();
    this.watch.close();
  }
}
