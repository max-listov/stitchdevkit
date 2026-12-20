import type { ProjectEnvVariable } from 'stitchkit/declaration';
import { z } from 'zod';
import type { DeclaredEnvironment } from './declared-environment.ts';

/**
 * What a value of each declared shape has to read as, in the words of the Zod schema an
 * application of that shape declares with: `z.coerce.number().int()` for an integer,
 * `z.coerce.number()` for any finite number (Zod v4 rejects `Infinity`, `-Infinity`, and `NaN`
 * by default), Zod's own environment booleans for a boolean
 * (`true`/`false`, `1`/`0`, `yes`/`no`, `on`/`off`, `y`/`n`, `enabled`/`disabled`, any case),
 * `z.url()` for a URL. A string is any value; an enum is one of its members.
 */
const SHAPE_SCHEMAS = {
  integer: z.coerce.number().int(),
  number: z.coerce.number(),
  boolean: z.stringbool(),
  url: z.url(),
};

const SHAPE_WORDS = {
  integer: 'an integer',
  number: 'a finite number',
  boolean: 'a boolean (true/false, 1/0, yes/no, on/off)',
  url: 'a URL',
};

/** Why one value does not have its declared shape, or `null`. Never the value itself. */
function shapeProblem(variable: ProjectEnvVariable, value: string): string | null {
  if (variable.shape === 'string') return null;
  if (variable.shape === 'enum') {
    const members = variable.members ?? [];
    return members.includes(value) ? null : `is not one of ${members.join(', ')}`;
  }
  return SHAPE_SCHEMAS[variable.shape].safeParse(value).success
    ? null
    : `is not ${SHAPE_WORDS[variable.shape]}`;
}

/** The variables a deployment's private file must hold: required, and not supplied by the deployment. */
export function namesRequiredOfPrivateFile(
  declared: DeclaredEnvironment,
  supplied: ReadonlySet<string>,
): string[] {
  return declared.variables
    .filter((variable) => variable.required && !supplied.has(variable.name))
    .map((variable) => variable.name);
}

/** The declared variables a deployment's private file may hold: every one it does not supply itself. */
export function namesDeclaredForPrivateFile(
  declared: DeclaredEnvironment,
  supplied: ReadonlySet<string>,
): string[] {
  return declared.variables
    .filter((variable) => !supplied.has(variable.name))
    .map((variable) => variable.name);
}

/**
 * Every way the private file fails the declaration, one line per variable, each naming the
 * variable and never its value: a required one that is absent or empty (`stitchkit/env` reads an
 * empty value as unset), and a value without its declared shape. Names the deployment supplies
 * itself are neither required nor judged: their values are its own.
 */
export function declaredEnvironmentProblems(input: {
  readonly declared: DeclaredEnvironment;
  readonly values: Readonly<Record<string, string>>;
  readonly supplied: ReadonlySet<string>;
}): string[] {
  const problems: string[] = [];
  for (const variable of input.declared.variables) {
    if (input.supplied.has(variable.name)) continue;
    const value = Object.hasOwn(input.values, variable.name)
      ? input.values[variable.name]
      : undefined;
    if (value === undefined || value === '') {
      if (variable.required)
        problems.push(
          value === undefined
            ? `${variable.name} is required and not set`
            : `${variable.name} is required and empty; an empty value is unset`,
        );
      continue;
    }
    const problem = shapeProblem(variable, value);
    if (problem) problems.push(`${variable.name} ${problem}`);
  }
  return problems;
}

/**
 * The names the release declaration still requires (`environmentNames.required`, which
 * `app.env.secret` fills) that the project declaration does not declare, one line each. With a
 * project declaration the release declaration's list is no second list: each of its names has to
 * be one of `env.variables`, and two lists that disagree are refused instead of read one after
 * the other.
 */
export function undeclaredReleaseRequirements(
  declared: DeclaredEnvironment,
  releaseRequired: readonly string[],
): string[] {
  const declaredNames = new Set(declared.variables.map((variable) => variable.name));
  return releaseRequired
    .filter((name) => !declaredNames.has(name))
    .map(
      (name) =>
        `${name} is required by the release declaration and not declared in ${declared.source} env.variables`,
    );
}
