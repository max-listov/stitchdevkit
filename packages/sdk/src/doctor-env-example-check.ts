import path from 'node:path';
import { readDeclaredEnvironment } from '../release/src/contract/declared-environment.ts';
import { readEnvironmentFile } from '../release/src/engine/environment-file-reading.ts';
import type { DoctorCheck } from './doctor-schema.ts';

/** The example of a project's private file, beside its declaration. */
const ENVIRONMENT_EXAMPLE_FILE = '.env.example';

function failed(detail: string): DoctorCheck {
  return { id: 'env-example', status: 'failed', blocking: true, detail };
}

/**
 * `.env.example` names exactly the variables the project declaration declares (`project.json`
 * `env.variables`): each of them, and nothing else. It is read by the grammar the application
 * reads its private file with (`stitchkit/env/file`), so an example that teaches a line the
 * application refuses is refused here first, by its line.
 *
 * A project without a declaration has no list to hold the example to, and gets no check: the
 * declaration is optional. One that declares no variables needs no example.
 */
export async function environmentExampleCheck(root: string): Promise<DoctorCheck | null> {
  let declared: Awaited<ReturnType<typeof readDeclaredEnvironment>>;
  try {
    declared = await readDeclaredEnvironment(root);
  } catch (error) {
    return failed(error instanceof Error ? error.message : String(error));
  }
  if (!declared) return null;
  const names = declared.variables.map((variable) => variable.name);
  const file = path.join(root, ENVIRONMENT_EXAMPLE_FILE);
  let example: Record<string, string>;
  try {
    example = readEnvironmentFile(file, ENVIRONMENT_EXAMPLE_FILE);
  } catch (error) {
    if (String(error).includes('environment-file-missing:')) {
      return names.length === 0
        ? {
            id: 'env-example',
            status: 'passed',
            blocking: true,
            detail: 'project.json declares no variables, so no .env.example is needed',
          }
        : failed(
            `${ENVIRONMENT_EXAMPLE_FILE} is missing; project.json declares ${names.join(', ')}`,
          );
    }
    return failed(error instanceof Error ? error.message : String(error));
  }
  const declaredNames = new Set(names);
  const missing = names.filter((name) => !Object.hasOwn(example, name));
  const extra = Object.keys(example)
    .filter((name) => !declaredNames.has(name))
    .sort();
  if (missing.length === 0 && extra.length === 0)
    return {
      id: 'env-example',
      status: 'passed',
      blocking: true,
      detail: `${ENVIRONMENT_EXAMPLE_FILE} names the ${names.length} variable(s) project.json declares`,
    };
  return failed(
    [
      ...(missing.length > 0
        ? [
            `${ENVIRONMENT_EXAMPLE_FILE} lacks ${missing.join(', ')} declared in project.json`,
          ]
        : []),
      ...(extra.length > 0
        ? [
            `${ENVIRONMENT_EXAMPLE_FILE} names ${extra.join(', ')}, which project.json does not declare`,
          ]
        : []),
    ].join('; '),
  );
}
