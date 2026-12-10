const REFUSAL = Symbol.for('stitchdevkit.release-refusal');

/**
 * A refusal a release command answers in one line, by its code and with its action: the operator
 * reads what to do, not a stack of DevKit. Recognised by a brand rather than by `instanceof`, so a
 * declaration that imports another installed copy of the package is still answered that way.
 */
export class ReleaseRefusal extends Error {
  readonly [REFUSAL] = true;
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = 'ReleaseRefusal';
  }
}

export function isReleaseRefusal(error: unknown): error is ReleaseRefusal {
  return (
    typeof error === 'object' && error !== null && Reflect.get(error, REFUSAL) === true
  );
}
