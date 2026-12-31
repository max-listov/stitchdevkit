import { stat } from 'node:fs/promises';
import path from 'node:path';
import { commandText, runFiniteCommand } from '../../../src/command.ts';
import { statOrNull } from '../../../src/fs-presence.ts';

const OUTPUT_MAX_BYTES = 4 * 1024 * 1024;
const STILL_TIMEOUT_MS = 120_000;
/** A recording of the longest kind an evidence holds, encoded by a loaded machine. */
const RECORDING_TIMEOUT_MS = 20 * 60_000;

/** How a tool of the machine ended: what it printed, or why it did not do it. */
export type ToolOutcome =
  | { readonly ok: true; readonly out: string }
  | { readonly ok: false; readonly reason: string };

export async function runTool(
  argv: readonly [string, ...string[]],
  options: { readonly cwd?: string; readonly timeoutMs?: number } = {},
): Promise<ToolOutcome> {
  try {
    const outcome = await runFiniteCommand({
      argv,
      environment: 'ambient',
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: OUTPUT_MAX_BYTES } },
      timeoutMs: options.timeoutMs ?? STILL_TIMEOUT_MS,
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    });
    if (outcome.exitCode === 0)
      return {
        ok: true,
        out: commandText(outcome, 'stdout', { trim: true, invalid: 'replace' }),
      };
    const said = commandText(outcome, 'stderr', { trim: true, invalid: 'replace' });
    return {
      ok: false,
      reason:
        said.slice(-500) ||
        `ended with ${outcome.signal ?? `exit code ${outcome.exitCode}`}`,
    };
  } catch (error) {
    // tolerates: a tool that cannot start or outlives its time; the reason goes to who asked for it.
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

/** A lossless WebP by the first encoder of the machine that can; the reasons when none can. */
export async function encodeWebp(
  source: string,
  target: string,
): Promise<{ readonly encoder: string } | { readonly reason: string }> {
  const encoders: readonly (readonly [string, ...string[]])[] = [
    ['cwebp', '-quiet', '-lossless', '-z', '6', source, '-o', target],
    [
      'magick',
      source,
      '-define',
      'webp:lossless=true',
      '-define',
      'webp:method=6',
      target,
    ],
    [
      'ffmpeg',
      '-v',
      'error',
      '-y',
      '-i',
      source,
      '-c:v',
      'libwebp',
      '-lossless',
      '1',
      '-compression_level',
      '6',
      target,
    ],
  ];
  const reasons: string[] = [];
  for (const argv of encoders) {
    const [encoder] = argv;
    if (Bun.which(encoder) === null) continue;
    const outcome = await runTool(argv);
    if (outcome.ok) return { encoder };
    reasons.push(`${encoder}: ${outcome.reason}`);
  }
  return {
    reason: reasons.join('; ') || 'no WebP encoder (cwebp, magick or ffmpeg)',
  };
}

/** H.264 in mp4, at most 1920 wide, without sound, which plays before it is loaded whole. */
export async function encodeMp4(
  source: string,
  target: string,
  quality: number,
): Promise<ToolOutcome> {
  return await runTool(
    [
      'ffmpeg',
      '-v',
      'error',
      '-y',
      '-i',
      source,
      '-an',
      '-c:v',
      'libx264',
      '-preset',
      'slow',
      '-crf',
      String(quality),
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
      /* The encoder takes even sides only. */
      '-vf',
      "scale='trunc(min(1920,iw)/2)*2':-2",
      target,
    ],
    { timeoutMs: RECORDING_TIMEOUT_MS },
  );
}

export const sizeOf = async (file: string): Promise<number> => (await stat(file)).size;

/** A name nobody has in the folder yet, so that a new file never replaces the shot of an earlier round. */
export async function freeName(
  folder: string,
  stem: string,
  extension: string,
): Promise<string> {
  for (let copy = 1; ; copy += 1) {
    const name = `${stem}${copy === 1 ? '' : `-${copy}`}.${extension}`;
    if ((await statOrNull(path.join(folder, name))) === null) return name;
  }
}

/**
 * The manifest as the formatter of the repository writes it. A repository without Biome keeps the plain JSON; a Biome
 * that refuses is heard, because the next check of the repository would refuse the same file.
 */
export async function formatLikeRepository(file: string, root: string): Promise<void> {
  const biome = path.join(root, 'node_modules', '.bin', 'biome');
  if ((await statOrNull(biome)) === null) return;
  const outcome = await runTool(
    [biome, 'format', '--write', '--no-errors-on-unmatched', file],
    { cwd: root },
  );
  if (!outcome.ok)
    throw new Error(
      `evidence-format-failed: Biome could not format ${path.relative(root, file)}: ${outcome.reason}`,
    );
}
