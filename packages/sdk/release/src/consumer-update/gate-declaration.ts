import { lstat, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { AppError } from 'stitchkit/server';
import { z } from 'zod';
import {
  CONSUMER_GATE_DECLARATION_PATH,
  ConsumerGateDeclarationSchema,
} from '../../../src/accountability/schemas.ts';
import { writeFileExactMode } from '../../../src/exact-mode-file.ts';
import { presenceOf } from '../../../src/fs-presence.ts';
import {
  PACKAGE_SCRIPT_NAME_PATTERN,
  readPackageScripts,
} from '../../../src/package-scripts.ts';

const SCRIPTS = `^${PACKAGE_SCRIPT_NAME_PATTERN}(,${PACKAGE_SCRIPT_NAME_PATTERN})*$`;

export const GateDeclarationRequestSchema = z.strictObject({
  root: z.string().min(1),
  /** The `package.json` scripts that prove the repository, in the order DevKit's update runs them. */
  scripts: z
    .string()
    .regex(new RegExp(SCRIPTS, 'u'), 'scripts are package.json names, comma-separated'),
});

export const GateDeclarationResultSchema = z.strictObject({
  file: z.string().min(1),
  commands: z.array(z.string().min(1)).min(1),
});

/**
 * Write the gate declaration of a repository that has none, from scripts its `package.json`
 * declares. The operator names them; a file already there is the repository's policy and is not
 * replaced — the write itself refuses to create over it — and a script the manifest does not
 * declare is refused, because the gate would fail on its first run. A refusal is typed, so the
 * command prints its code and cause.
 */
export async function writeGateDeclaration(
  request: z.infer<typeof GateDeclarationRequestSchema>,
): Promise<z.infer<typeof GateDeclarationResultSchema>> {
  const root = path.resolve(request.root);
  const file = path.join(root, CONSUMER_GATE_DECLARATION_PATH);
  const manifest = await readPackageScripts(root);
  if (manifest.status !== 'read')
    throw new AppError('gate-declaration-package-unreadable', {
      status: 400,
      message: `${manifest.file} ${manifest.status === 'absent' ? 'is absent' : manifest.reason}: the gates are its scripts`,
    });
  const scripts = [...new Set(request.scripts.split(','))];
  const missing = scripts.filter((script) => manifest.scripts[script] === undefined);
  if (missing.length > 0)
    throw new AppError('gate-declaration-script-undeclared', {
      status: 400,
      message: `${manifest.file} declares no ${missing.join(', ')}`,
    });
  const declaration = ConsumerGateDeclarationSchema.parse({
    schemaVersion: 1,
    commands: scripts.map((script) => `bun run ${script}`),
  });
  try {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFileExactMode(
      file,
      `${JSON.stringify({ schemaVersion: 1, commands: declaration.commands }, null, 2)}\n`,
      { mode: 0o644, flag: 'wx' },
    );
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : null;
    const existing = await presenceOf(() => lstat(file));
    if (code === 'EEXIST' && existing.status === 'ok' && existing.value.isFile())
      throw new AppError('gate-declaration-exists', {
        status: 409,
        message: `${file} is the repository's gate policy already; change it there`,
        cause: error,
      });
    throw new AppError('gate-declaration-unwritable', {
      status: 500,
      message: `${file} cannot be written: ${error instanceof Error ? error.message : String(error)}`,
      cause: error,
    });
  }
  return { file, commands: declaration.commands };
}
