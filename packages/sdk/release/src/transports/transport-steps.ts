import { activeReleaseProgress } from '../progress/progress-stream.ts';

/**
 * The steps of one direct transport and how long each took, said in one line.
 *
 * `transport` is one number in the release's timings, and it holds everything from making the
 * staging on the node to the node's verdict: a site's release that sent 1.5 MB reported 51.5 s,
 * and nothing said whether the files, the ssh connections or the node's own release took it.
 * Each step is timed where it runs, recorded in the progress stream as `transport/<step>`, and
 * the line names them in order with the time the transport took in all.
 */
export class TransportSteps {
  private readonly steps: { name: string; durationMs: number }[] = [];
  private readonly startedAt = performance.now();

  async time<T>(name: string, action: () => Promise<T>): Promise<T> {
    const startedAt = performance.now();
    try {
      return await action();
    } finally {
      const durationMs = Math.round(performance.now() - startedAt);
      this.steps.push({ name, durationMs });
      const progress = activeReleaseProgress();
      if (progress && !progress.closed)
        progress.record({
          kind: 'step.finished',
          stage: null,
          step: `transport/${name}`,
          durationMs,
          outage: false,
        });
    }
  }

  /** The line a release prints about its transport; null when no step ran. */
  describe(): string | null {
    if (this.steps.length === 0) return null;
    const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
    return `→ transport ${seconds(performance.now() - this.startedAt)}: ${this.steps
      .map((step) => `${step.name} ${seconds(step.durationMs)}`)
      .join(' · ')}`;
  }
}
