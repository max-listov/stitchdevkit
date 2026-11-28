/** The command ran and refused: a mismatch, an unconfirmed reset, a node that said no. */
export const EXIT_REFUSED = 1;
/** The command could not be run as asked: bad arguments, a journal that does not parse, no active epoch. */
const EXIT_USAGE = 2;

/** An expected failure of the repository-side commands: its message is for the operator and its status is the exit code. */
export class EpochCliError extends Error {
  readonly exitCode: number;
  constructor(message: string, exitCode: number = EXIT_USAGE, options?: ErrorOptions) {
    super(message, options);
    this.name = 'EpochCliError';
    this.exitCode = exitCode;
  }
}
