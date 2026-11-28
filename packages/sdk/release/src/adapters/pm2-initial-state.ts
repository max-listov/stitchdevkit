import { constants } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'dotenv';
import { sha256Hex } from '../../../src/canonical-json.ts';
import type { InitialPm2Checkpoint, Pm2InitialAdoption } from './pm2-initial-contract.ts';

type Declaration = Pm2InitialAdoption['processes'][string]['stateEnvironmentFile'];
type Evidence = InitialPm2Checkpoint['processes'][number]['stateEnvironmentFile'];
const MAX_CONFIG_BYTES = 64 * 1024;

/** The declaration describes static dotenv values, not application code or expansion. */
export async function readInitialStateFile(
  declaration: Declaration,
  startedAt?: number,
): Promise<{ values: Record<string, string>; evidence: Evidence }> {
  if (!declaration) return { values: {}, evidence: undefined };
  const resolved = await realpath(declaration.path);
  const handle = await open(
    resolved,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size > MAX_CONFIG_BYTES)
      throw new Error('Initial state configuration must be a bounded regular file');
    if (startedAt !== undefined && Math.max(before.mtimeMs, before.ctimeMs) > startedAt)
      throw new Error('Initial state configuration changed after predecessor startup');
    const buffer = Buffer.alloc(MAX_CONFIG_BYTES + 1);
    let size = 0;
    while (size < buffer.length) {
      const read = await handle.read(buffer, size, buffer.length - size, size);
      if (!read.bytesRead) break;
      size += read.bytesRead;
    }
    const after = await handle.stat();
    const named = await stat(declaration.path);
    const bytes = buffer.subarray(0, size);
    if (
      size > MAX_CONFIG_BYTES ||
      size !== before.size ||
      after.mtimeMs !== before.mtimeMs ||
      after.ctimeMs !== before.ctimeMs ||
      named.dev !== before.dev ||
      named.ino !== before.ino ||
      named.mtimeMs !== before.mtimeMs ||
      named.ctimeMs !== before.ctimeMs ||
      (await realpath(declaration.path)) !== resolved ||
      sha256Hex(bytes) !== declaration.sha256
    )
      throw new Error('Initial state configuration identity changed');
    return {
      values: parse(bytes),
      evidence: { ...declaration, realpath: resolved },
    };
  } finally {
    await handle.close();
  }
}

export function initialStateValue(
  name: string,
  env: Record<string, string>,
  values: Record<string, string>,
): string | undefined {
  const caller = env[name];
  const configured = values[name];
  if (caller !== undefined && configured !== undefined && caller !== configured)
    throw new Error(
      `Initial state configuration conflicts with caller environment: ${name}`,
    );
  if (configured?.includes('$'))
    throw new Error(`Initial state configuration expansion is unsupported: ${name}`);
  return caller ?? configured;
}

export async function verifyInitialState(
  process: InitialPm2Checkpoint['processes'][number],
): Promise<void> {
  const { values, evidence } = await readInitialStateFile(process.stateEnvironmentFile);
  if (evidence?.realpath !== process.stateEnvironmentFile?.realpath)
    throw new Error('Initial state configuration path changed');
  for (const [name, target] of Object.entries(process.statePaths)) {
    const value = initialStateValue(name, process.configuration.env, values);
    if (
      !value ||
      (await realpath(path.resolve(process.configuration.cwd, value))) !== target
    )
      throw new Error('Initial PM2 state path changed');
  }
}
