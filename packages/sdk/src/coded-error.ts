/**
 * An error whose callers branch on `code`, never on its message.
 *
 * A message is operator text: it may carry a path, a sha or a native detail, and the next
 * edit of its wording must not change what the program does. Anything that classifies a
 * failure of this repository's own making reads `code` (or `instanceof` a subclass); the
 * message stays for the log. The `cause` of the underlying failure rides along on every
 * rethrow so the full reason survives behind a safe external code.
 */
export class CodedError<Code extends string> extends Error {
  readonly code: Code;

  constructor(code: Code, message: string = code, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
  }
}
