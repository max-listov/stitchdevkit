import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  type ProjectDeclarationVersion1,
  type ProjectEnvVariable,
  parseProjectDeclaration,
} from 'stitchkit/declaration';
import { isMissing } from '../../../src/fs-presence.ts';

/** The project declaration's file, at the root of the repository (`stitchkit/declaration`). */
export const PROJECT_DECLARATION_FILE = 'project.json';

/** An `env.variables` entry from either a version 2 or a version 1 project declaration. */
export type DeclaredEnvironmentVariable =
  ProjectEnvVariable | ProjectDeclarationVersion1['env']['variables'][number];

/**
 * What a project's declaration says about its environment: the variables the application reads,
 * by name, shape, whether a deployment must supply it and the members of an enum, plus per-variable
 * `secret` flags in schema version 2, and the variables its listening roles name for their port and
 * bind address.
 *
 * It is the one list of a project's variables. A project without a declaration has none, and the
 * release declaration's own names (`environmentNames.required`, `app.env.secret`) are read in its
 * place; a declaration is optional, and its absence is never a refusal. Version 1 leaves `secrecy`
 * absent (`undefined`) rather than coercing unknown secrecy to `false`.
 */
export type DeclaredEnvironment = {
  /** Where it was read, for a refusal to name: a path, or the file at a commit. */
  readonly source: string;
  readonly variables: readonly DeclaredEnvironmentVariable[];
  readonly listenerVariables: readonly string[];
} & (
  | { readonly schemaVersion: 1; readonly secrecy?: undefined }
  | { readonly schemaVersion: 2; readonly secrecy: ReadonlyMap<string, boolean> }
);

/** The environment of a declaration's text; a declaration that does not parse is refused by its source. */
export function parseDeclaredEnvironment(
  text: string,
  source: string,
): DeclaredEnvironment {
  let written: unknown;
  try {
    written = JSON.parse(text);
  } catch (cause) {
    throw new Error(`project-declaration-invalid: ${source} is not JSON`, { cause });
  }
  let declaration: ReturnType<typeof parseProjectDeclaration>;
  try {
    declaration = parseProjectDeclaration(written);
  } catch (cause) {
    throw new Error(
      `project-declaration-invalid: ${source} is not a project declaration this DevKit reads: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }
  const listenerVariables = declaration.roles.flatMap((role) =>
    role.listener ? [role.listener.portVariable, role.listener.bindVariable] : [],
  );
  if (declaration.schemaVersion === 1) {
    return {
      schemaVersion: 1,
      source,
      variables: declaration.env.variables,
      listenerVariables,
    };
  }
  return {
    schemaVersion: 2,
    source,
    variables: declaration.env.variables,
    secrecy: new Map(
      declaration.env.variables.map((variable) => [variable.name, variable.secret]),
    ),
    listenerVariables,
  };
}

/** The declared environment of the project at `projectRoot`, or `null` when it declares none. */
export async function readDeclaredEnvironment(
  projectRoot: string,
): Promise<DeclaredEnvironment | null> {
  const file = path.join(projectRoot, PROJECT_DECLARATION_FILE);
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (isMissing(error)) return null;
    throw new Error(`project-declaration-unreadable: ${file}`, { cause: error });
  }
  return parseDeclaredEnvironment(text, file);
}
