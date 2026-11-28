import path from 'node:path';
import { z } from 'zod';
import { RELEASE_STATE_ROOT_ENV } from '../../../src/application-state-root.ts';
import { GitShaSchema } from '../../../src/wire-primitives.ts';
import {
  RELEASE_IDENTITY_FILE_ENV,
  RELEASE_ROOT_ENV,
  RELEASE_SHA_ENV,
} from '../contract/environment.ts';

const AbsolutePathSchema = z
  .string()
  .min(1)
  .refine((value) => path.isAbsolute(value) && !/\0|\r|\n/.test(value), {
    error: 'expected an absolute path without control characters',
  });
const ManagedEnvironmentSchema = z.strictObject({
  releaseSha: GitShaSchema,
  releaseRoot: AbsolutePathSchema,
  stateRoot: AbsolutePathSchema,
  identityFile: AbsolutePathSchema,
});

export type ApplicationRuntimeContext =
  | { status: 'local' }
  | { status: 'managed'; environment: z.infer<typeof ManagedEnvironmentSchema> }
  | { status: 'invalid'; issues: { field: string; message: string }[] };

/** Absence is local; partial or malformed managed identity is never local. */
export function readApplicationRuntimeContext(
  environment: Readonly<Record<string, string | undefined>> = Bun.env,
): ApplicationRuntimeContext {
  const fields = {
    releaseSha: environment[RELEASE_SHA_ENV],
    releaseRoot: environment[RELEASE_ROOT_ENV],
    stateRoot: environment[RELEASE_STATE_ROOT_ENV],
    identityFile: environment[RELEASE_IDENTITY_FILE_ENV],
  };
  if (Object.values(fields).every((value) => value === undefined))
    return { status: 'local' };
  const parsed = ManagedEnvironmentSchema.safeParse(fields);
  if (parsed.success) return { status: 'managed', environment: parsed.data };
  return {
    status: 'invalid',
    issues: parsed.error.issues.map((issue) => ({
      field: issue.path.join('.'),
      message: issue.message,
    })),
  };
}
