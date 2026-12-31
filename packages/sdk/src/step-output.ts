import { CodedError } from './coded-error.ts';

/** Optional observer receiving structured command summary output for `STITCHKIT_STEPS`. */
export type StepOutputObserver = (output: unknown) => void;

/** Why a command did not do its work: what it prints as its error, in one line, and the code that begins it. */
export interface StepRefusal {
  readonly code?: string;
  readonly reason: string;
}
export type StepRefusalObserver = (refusal: StepRefusal) => void;

/**
 * `task-taken: …` begins with its code. Of a text of several lines the first two stand, with how many there are
 * before the second: a step cuts a long reason at its end.
 */
export function stepRefusalOf(error: unknown): StepRefusal {
  const text = error instanceof Error ? error.message : String(error);
  const [first = '', ...details] = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
  const code =
    error instanceof CodedError
      ? error.code
      : /^([a-z][a-z0-9]*(?:-[a-z0-9]+)+): /.exec(first)?.[1];
  const [detail] = details;
  const of = details.length > 1 ? `1 of ${details.length}: ` : '';
  return {
    ...(code === undefined ? {} : { code }),
    reason: detail === undefined ? first : `${first}; ${of}${detail}`,
  };
}
