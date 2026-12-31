import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { runFolder, runHomeFolder } from '../../../src/devkit-folders.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import type { ProcessEnvironment } from '../cli-context.ts';
import { EvidenceViewportSchema } from '../evidence/schema.ts';
import { asciiSlug } from '../evidence-build/slug.ts';
import { drawPng, findChromium } from './chromium.ts';
import { readCollageImage } from './image.ts';
import {
  type CollagePair,
  type CollageSvg,
  pairSvg,
  sheetScale,
  sheetSvg,
} from './svg.ts';

const SaidSchema = z.string().trim().min(1);

/** What a person writes: the pairs, and where the collages go. */
const CollageRequestSchema = z.strictObject({
  title: SaidSchema.default('Visual proof'),
  outputDir: SaidSchema.optional(),
  labels: z
    .strictObject({ before: SaidSchema, after: SaidSchema })
    .default({ before: 'Before', after: 'After' }),
  pairs: z
    .array(
      z.strictObject({
        name: SaidSchema,
        viewport: EvidenceViewportSchema.optional(),
        before: SaidSchema,
        after: SaidSchema,
      }),
    )
    .min(1),
});

const PixelsSchema = z.strictObject({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});
/* A picture that was not drawn has the reason in `pngError`; neither is there when none was asked for. */
const DrawnSchema = z.strictObject({
  svg: z.string(),
  png: z.string().nullable(),
  pngError: z.string().nullable(),
});

/** What was made of it, which also lies beside the collages as `proof-manifest.json`. */
export const EvidenceCollageSchema = z.strictObject({
  schema: z.literal('evidence-collage/v1'),
  title: z.string(),
  request: z.string(),
  folder: z.string(),
  browser: z.string().nullable(),
  pairs: z.array(
    z.strictObject({
      name: z.string(),
      viewport: z.string().nullable(),
      pixels: PixelsSchema,
      previewScale: z.number().positive(),
      before: z.string(),
      after: z.string(),
      compare: DrawnSchema,
    }),
  ),
  sheet: DrawnSchema.extend({ pixels: PixelsSchema }),
});
export type EvidenceCollage = z.infer<typeof EvidenceCollageSchema>;

function isInside(folder: string, file: string): boolean {
  const relative = path.relative(folder, file);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

/** The folder of the collages: in the cache of the account, so that a repository never takes them for its own files. */
function outputFolder(
  request: z.infer<typeof CollageRequestSchema>,
  file: string,
  environment: ProcessEnvironment,
): string {
  const own = path.join(runFolder('cache', environment), 'collages');
  const slug =
    asciiSlug(request.title) || asciiSlug(path.basename(file, path.extname(file)));
  if (request.outputDir === undefined) return path.join(own, slug || 'proof');
  const cache = runHomeFolder('cache', environment) ?? path.dirname(path.dirname(own));
  const folder = path.resolve(path.dirname(file), request.outputDir);
  if (!isInside(cache, folder))
    throw new Error(
      `collage-outside-the-cache: outputDir must be inside ${cache}: ${folder}`,
    );
  return folder;
}

/**
 * Put each pair of pictures side by side, and all of them on one sheet, as SVG and PNG. The pictures stand as they are:
 * a pair of two sizes is refused before anything is written, because making them equal would change what they prove.
 */
export async function makeCollage(
  requestFile: string,
  options: { readonly environment: ProcessEnvironment; readonly svgOnly?: boolean },
): Promise<EvidenceCollage> {
  const file = path.resolve(requestFile);
  const parsed = CollageRequestSchema.safeParse(
    parseJsonOrNull(await readFile(file, 'utf8')),
  );
  if (!parsed.success)
    throw new Error(`collage-request-invalid: ${file}\n${z.prettifyError(parsed.error)}`);
  const request = parsed.data;
  const folder = outputFolder(request, file, options.environment);

  const pairs: CollagePair[] = [];
  for (const { name, viewport, ...files } of request.pairs) {
    const [before, after] = await Promise.all(
      [files.before, files.after].map((image) =>
        readCollageImage(path.resolve(path.dirname(file), image)),
      ),
    );
    if (before === undefined || after === undefined) continue;
    if (before.width !== after.width || before.height !== after.height)
      throw new Error(
        `collage-sizes-differ: «${name}»: before ${before.width}×${before.height}px, after ${after.width}×${after.height}px`,
      );
    pairs.push({ name, before, after, ...(viewport === undefined ? {} : { viewport }) });
  }

  const browser = options.svgOnly ? null : await findChromium(options.environment);
  await mkdir(folder, { recursive: true });
  const draw = async (name: string, svg: CollageSvg) => {
    const source = path.join(folder, `${name}.svg`);
    await writeFile(source, svg.source);
    if (options.svgOnly) return { svg: source, png: null, pngError: null };
    const png = path.join(folder, `${name}.png`);
    const pngError =
      browser === null
        ? 'no Chromium: install one with Playwright or name it in PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH'
        : await drawPng(source, png, svg, browser);
    return { svg: source, png: pngError === null ? png : null, pngError };
  };

  const drawn: EvidenceCollage['pairs'] = [];
  for (const [index, pair] of pairs.entries()) {
    const number = String(index + 1).padStart(2, '0');
    const { before, after } = pair;
    drawn.push({
      name: pair.name,
      viewport: pair.viewport ?? null,
      pixels: { width: before.width, height: before.height },
      previewScale: sheetScale(pair),
      before: before.path,
      after: after.path,
      compare: await draw(
        `compare-${number}-${asciiSlug(pair.name) || 'pair'}`,
        pairSvg(pair, request.labels),
      ),
    });
  }
  const sheet = sheetSvg(request.title, pairs, request.labels);
  const collage: EvidenceCollage = {
    schema: 'evidence-collage/v1',
    title: request.title,
    request: file,
    folder,
    browser,
    pairs: drawn,
    sheet: {
      ...(await draw('proof-sheet', sheet)),
      pixels: { width: sheet.width, height: sheet.height },
    },
  };
  await writeFile(
    path.join(folder, 'proof-manifest.json'),
    `${JSON.stringify(collage, null, 2)}\n`,
  );
  return collage;
}
