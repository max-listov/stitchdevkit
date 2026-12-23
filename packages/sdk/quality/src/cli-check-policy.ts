import { existsSync } from 'node:fs';
import path from 'node:path';
import { NativeCommandError, runNativeCommand } from 'stitchkit/process';
import type { CliContext } from './cli-context.ts';
import { PASSPORT_FILE, type Passport } from './passport-schema.ts';
import { policyFromDeclaration } from './policy-declaration.ts';

/** The Biome the project installed, which is the one its configuration and plugins were written for. */
export function projectBiome(root: string): string | null {
  const installed = path.join(root, 'node_modules/.bin/biome');
  return existsSync(installed) ? installed : null;
}

/** Ten minutes: the check lints the whole tree. */
const BIOME_TIMEOUT_MS = 600_000;
/** One diagnostic per violation; 64 MiB covers a tree that opens tens of thousands. */
const BIOME_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

/**
 * Run the project's Biome with these arguments: `null` when it answered yes, else what it said. Biome
 * speaks its own diagnostics; its caller relays them and takes only the verdict from here.
 */
export async function runProjectBiome(
  root: string,
  executable: string,
  args: readonly string[],
): Promise<{ code: number; said: string } | null> {
  const result = await runNativeCommand({
    executable,
    args: [...args],
    cwd: root,
    envPolicy: 'ambient',
    descendants: 'terminate-after-leader',
    timeoutMs: BIOME_TIMEOUT_MS,
    capture: true,
    maxOutputBytes: BIOME_MAX_OUTPUT_BYTES,
  }).catch((error: unknown) => {
    if (error instanceof NativeCommandError) return error;
    throw error;
  });
  if (result instanceof NativeCommandError)
    return { code: 1, said: `Biome did not complete: ${result.message}` };
  if (result.exitCode === 0) return null;
  const text = new TextDecoder();
  return {
    code: result.exitCode ?? 1,
    said: `${text.decode(result.stdout)}${text.decode(result.stderr)}`.trimEnd(),
  };
}

export async function runBiome(context: CliContext): Promise<number> {
  const biome = projectBiome(context.cwd);
  if (biome === null) {
    context.err(
      'Biome is not installed in this project (node_modules/.bin/biome): install @biomejs/biome, which the shared policy runs on',
    );
    return 1;
  }
  const refused = await runProjectBiome(context.cwd, biome, [
    'check',
    '--error-on-warnings',
  ]);
  if (refused === null) return 0;
  for (const line of refused.said.split('\n')) context.err(line);
  return refused.code;
}

/** What a repository says about the code rules: it took a profile, declined one, or said nothing. */
type PolicyStanding =
  | { status: 'declared' }
  | { status: 'declined'; reason: string }
  | { status: 'undeclared' };

export function policyStanding(passport: Passport): PolicyStanding {
  if (policyFromDeclaration(passport) !== null) return { status: 'declared' };
  const reason = passport.rules?.noBiomeProfile;
  return reason === undefined ? { status: 'undeclared' } : { status: 'declined', reason };
}

/** What a repository without a profile is told, by the check and by the doctor alike. */
export const UNDECLARED_POLICY = `${PASSPORT_FILE} declares no rules.biomeProfile, so no lint rule of the suite reads this code. Connect one with \`devkit quality connect\` (strict, or \`devkit quality connect core\` to start smaller). A repository that wants none says why in rules.noBiomeProfile.`;
