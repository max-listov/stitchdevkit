import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { statOrNull } from '../../../src/fs-presence.ts';
import { withRunScratch } from '../../../src/run-scratch.ts';
import type { ProcessEnvironment } from '../cli-context.ts';
import { runTool } from '../evidence-build/tools.ts';

/** The longest side Chromium draws into one picture. */
const LONGEST_SIDE = 16_000;
const DRAWING_TIMEOUT_MS = 60_000;

const PLAYWRIGHT_CACHES = ['Library/Caches/ms-playwright', '.cache/ms-playwright'];
const PLAYWRIGHT_BUILDS = [
  'chromium_headless_shell-*/chrome-headless-shell-*/chrome-headless-shell',
  'chromium-*/chrome-mac*/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
  'chromium-*/chrome-mac*/Chromium.app/Contents/MacOS/Chromium',
  'chromium-*/chrome-linux*/chrome',
];
const INSTALLED = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
];

const isFile = async (file: string): Promise<boolean> =>
  (await statOrNull(file))?.isFile() ?? false;

const buildOf = (file: string): number => Number(/-(\d+)\//u.exec(file)?.[1] ?? 0);

/**
 * The browser that draws a collage: the one the environment names, else one kept for automation (the newest headless
 * shell of Playwright, then its Chromium), and the browser of the person last.
 */
export async function findChromium(
  environment: ProcessEnvironment,
): Promise<string | null> {
  const named = environment.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  if (named) {
    if (await isFile(named)) return named;
    throw new Error(
      `collage-browser-missing: PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH names ${named}, which is not there`,
    );
  }
  const home = environment.HOME ?? homedir();
  for (const cache of PLAYWRIGHT_CACHES) {
    const root = path.join(home, cache);
    if ((await statOrNull(root)) === null) continue;
    for (const pattern of PLAYWRIGHT_BUILDS) {
      const found = [...new Bun.Glob(pattern).scanSync({ cwd: root, onlyFiles: true })];
      const [newest] = found.sort((a, b) => buildOf(b) - buildOf(a));
      if (newest !== undefined) return path.join(root, newest);
    }
  }
  for (const installed of INSTALLED) if (await isFile(installed)) return installed;
  for (const name of ['chromium', 'chromium-browser', 'google-chrome']) {
    const found = Bun.which(name, { PATH: environment.PATH ?? '' });
    if (found !== null) return found;
  }
  return null;
}

/**
 * Draw an SVG as a PNG of its own size; the reason when it was not drawn. The browser has an empty profile that goes
 * with it: the installed one would open the profile of the person.
 */
export async function drawPng(
  svg: string,
  png: string,
  size: { readonly width: number; readonly height: number },
  browser: string,
): Promise<string | null> {
  if (size.width > LONGEST_SIDE || size.height > LONGEST_SIDE)
    return `${size.width}×${size.height} is larger than the ${LONGEST_SIDE} pixels a browser draws`;
  return await withRunScratch({ prefix: 'devkit-collage' }, async ({ root }) => {
    const outcome = await runTool(
      [
        browser,
        '--headless=new',
        ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []),
        `--user-data-dir=${root}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-gpu',
        '--hide-scrollbars',
        '--force-device-scale-factor=1',
        '--run-all-compositor-stages-before-draw',
        `--window-size=${size.width},${size.height}`,
        `--screenshot=${png}`,
        pathToFileURL(svg).href,
      ],
      { timeoutMs: DRAWING_TIMEOUT_MS },
    );
    if (!outcome.ok) return outcome.reason;
    return (await isFile(png)) ? null : `${browser} ended without the picture`;
  });
}
