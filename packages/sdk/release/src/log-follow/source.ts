/** A command that writes something each time the log gains an entry; what it writes is not read. */
export interface LogOutputCommand {
  readonly argv: (
    sinceSeconds: number,
  ) => readonly [executable: string, ...args: string[]];
  /** The one output that speaks of this log; without it either does. */
  readonly channel?: 'stdout' | 'stderr';
}

/**
 * Where a log is, as far as being told of a change needs it: files whose change is an event, and
 * commands whose output is one. The page itself is read by the reader that named the source.
 */
export interface LogSource {
  readonly files: readonly string[];
  readonly commands: readonly LogOutputCommand[];
}

/** The journal of one unit: `journalctl` waits on the journal itself and prints only this unit's entries. */
export function journalLogSource(input: {
  readonly journalctl?: string;
  readonly domainArgs?: readonly string[];
  readonly namespace?: string;
  readonly unit: string;
}): LogSource {
  return {
    files: [],
    commands: [
      {
        channel: 'stdout',
        argv: (sinceSeconds) => [
          input.journalctl ?? '/usr/bin/journalctl',
          ...(input.domainArgs ?? []),
          ...(input.namespace ? [`--namespace=${input.namespace}`] : []),
          '--unit',
          input.unit,
          '--follow',
          '--no-tail',
          `--since=@${sinceSeconds}`,
          '--quiet',
          '--output=cat',
          '--output-fields=_PID',
        ],
      },
    ],
  };
}

export function sameLogSource(left: LogSource, right: LogSource): boolean {
  const key = (source: LogSource) =>
    JSON.stringify([
      source.files,
      source.commands.map(({ argv, channel }) => [argv(0), channel ?? null]),
    ]);
  return key(left) === key(right);
}
