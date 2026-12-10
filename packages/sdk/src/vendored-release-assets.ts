import os from 'node:os';
import { commandText, runFiniteCommand } from './command.ts';

const GH_TIMEOUT_MS = 120_000;

export async function gh(argv: readonly string[]): Promise<string> {
  const outcome = await runFiniteCommand({
    argv: ['gh', ...argv],
    cwd: os.tmpdir(),
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 4 * 1024 * 1024 } },
    timeoutMs: GH_TIMEOUT_MS,
  });
  if (outcome.exitCode !== 0)
    throw new Error(
      `gh ${argv.slice(0, 2).join(' ')} exited ${outcome.exitCode}: ${commandText(outcome, 'stderr', { trim: true, invalid: 'replace' })}`,
    );
  return commandText(outcome, 'stdout', { trim: false, invalid: 'refuse' });
}

export const escapeRegExp = (text: string) =>
  text.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&');

function assetPattern(asset: string): RegExp {
  const [before = '', after = ''] = asset.split('{version}');
  return new RegExp(`^${escapeRegExp(before)}(\\d+(?:\\.\\d+)*)${escapeRegExp(after)}$`);
}

export function versionOf(asset: string, name: string): string | null {
  return assetPattern(asset).exec(name)?.[1] ?? null;
}
