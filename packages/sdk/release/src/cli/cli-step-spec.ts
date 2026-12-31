import type { CliStepOptions } from 'stitchkit/cli';
import type { z } from 'zod';

/** How one command of `devkit` is told to the program that started it. */
export interface DevkitStepSpec {
  readonly operation: string;
  readonly effect?:
    | CliStepOptions['effect']
    | ((input: Readonly<Record<string, unknown>>) => CliStepOptions['effect']);
  readonly shown: NonNullable<CliStepOptions['shown']>;
  readonly schemas: {
    readonly input: z.ZodType;
    readonly output: z.ZodType;
  };
  readonly readInput: (rest: readonly string[], cwd: string) => Record<string, unknown>;
}

/** The input by the command's own parser; a line it refuses is told by the command, and the step has none. */
export function readOr(
  refused: Record<string, unknown>,
  read: () => Record<string, unknown>,
): Record<string, unknown> {
  try {
    return read();
  } catch {
    // tolerates: the command reads the same line next and answers its refusal itself.
    return refused;
  }
}
