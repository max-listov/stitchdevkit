/**
 * A command line the runner cannot read: the reason in one line and the usage of the command it
 * was meant for. The runner prints the two and exits 2; the message holds both, so a caller that
 * lets the error escape still shows the usage.
 */
export class ReleaseUsageError extends Error {
  readonly reason: string;
  readonly usage: string;

  constructor(reason: string, usage: string) {
    super(`${reason}\n\n${usage}`);
    this.name = 'ReleaseUsageError';
    this.reason = reason;
    this.usage = usage;
  }
}
