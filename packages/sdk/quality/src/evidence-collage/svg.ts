import type { CollageImage, PixelSize } from './image.ts';

const EDGE = 20;
const SHEET_EDGE = 24;
const GAP = 20;
const ROW_GAP = 24;
const HEAD = 80;
const SHEET_TITLE = 58;
/** The widest a picture stands in the sheet of all pairs. */
const SHEET_IMAGE_WIDTH = 720;

export interface CollageLabels {
  readonly before: string;
  readonly after: string;
}

/** Two pictures of one size and what they show. */
export interface CollagePair {
  readonly name: string;
  readonly viewport?: string;
  readonly before: CollageImage;
  readonly after: CollageImage;
}

export interface CollageSvg extends PixelSize {
  readonly source: string;
}

const escapeXml = (text: string): string =>
  text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');

function svgDocument(size: PixelSize, body: readonly string[]): CollageSvg {
  const { width, height } = size;
  return {
    width,
    height,
    source: `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <rect width="100%" height="100%" fill="#11100f"/>
  <style>
    text { font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    .title { fill: #f1eadf; font-size: 22px; font-weight: 600; }
    .meta { fill: #938b80; font-size: 14px; }
    .label { fill: #d69a20; font-size: 16px; font-weight: 700; letter-spacing: 0.12em; }
  </style>
  ${body.join('\n  ')}
</svg>
`,
  };
}

/** One pair at `at`, each picture `scale` of its size: the name, what it is a picture of, and the two side by side. */
function pairBody(
  pair: CollagePair,
  labels: CollageLabels,
  at: { readonly x: number; readonly y: number },
  scale: number,
  shown: string,
): string[] {
  const width = Math.round(pair.before.width * scale);
  const height = Math.round(pair.before.height * scale);
  const top = at.y + HEAD;
  const meta = [
    pair.viewport && `viewport ${pair.viewport}`,
    `source ${pair.before.width}×${pair.before.height}px`,
    shown,
  ];
  const side = (image: CollageImage, label: string, x: number) => [
    `<text class="label" x="${x}" y="${at.y + 70}">${escapeXml(label.toUpperCase())}</text>`,
    `<rect x="${x - 1}" y="${top - 1}" width="${width + 2}" height="${height + 2}" fill="#1d1a18" stroke="#3c3732"/>`,
    `<image href="${image.dataUrl}" x="${x}" y="${top}" width="${width}" height="${height}"/>`,
  ];
  return [
    `<text class="title" x="${at.x}" y="${at.y + 22}">${escapeXml(pair.name)}</text>`,
    `<text class="meta" x="${at.x}" y="${at.y + 45}">${escapeXml(meta.filter(Boolean).join(' · '))}</text>`,
    ...side(pair.before, labels.before, at.x),
    ...side(pair.after, labels.after, at.x + width + GAP),
  ];
}

/** One pair, each picture in its own pixels. */
export function pairSvg(pair: CollagePair, labels: CollageLabels): CollageSvg {
  return svgDocument(
    {
      width: EDGE * 2 + pair.before.width * 2 + GAP,
      height: EDGE * 2 + HEAD + pair.before.height,
    },
    pairBody(pair, labels, { x: EDGE, y: EDGE }, 1, 'native 100%'),
  );
}

export const sheetScale = ({ before }: CollagePair): number =>
  Math.min(1, SHEET_IMAGE_WIDTH / before.width);

/** Every pair under one title, the wide ones made smaller and none cut. */
export function sheetSvg(
  title: string,
  pairs: readonly CollagePair[],
  labels: CollageLabels,
): CollageSvg {
  const rows = pairs.map((pair) => {
    const scale = sheetScale(pair);
    return {
      pair,
      scale,
      width: Math.round(pair.before.width * scale) * 2 + GAP,
      height: HEAD + Math.round(pair.before.height * scale),
    };
  });
  const across = Math.max(...rows.map(({ width }) => width));
  const body = [
    `<text class="title" x="${SHEET_EDGE}" y="${SHEET_EDGE + 24}">${escapeXml(title)}</text>`,
  ];
  let y = SHEET_EDGE + SHEET_TITLE;
  for (const { pair, scale, width, height } of rows) {
    const x = SHEET_EDGE + Math.round((across - width) / 2);
    const shown = `preview ${Math.round(scale * 10_000) / 100}% · no crop`;
    body.push(...pairBody(pair, labels, { x, y }, scale, shown));
    y += height + ROW_GAP;
  }
  return svgDocument(
    { width: SHEET_EDGE * 2 + across, height: y - ROW_GAP + SHEET_EDGE },
    body,
  );
}
