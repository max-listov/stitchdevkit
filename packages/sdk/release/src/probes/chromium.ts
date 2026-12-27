import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { z } from 'zod';
import {
  ambientEnvironmentWithoutInspector,
  commandText,
  runFiniteCommand,
} from '../../../src/command.ts';
import { CommandBoundError } from '../../../src/command-error.ts';
import { withRunScratch } from '../../../src/run-scratch.ts';
import type { ReleaseProbe, ReleaseProbeAttemptDetail } from '../contract/adapters.ts';
import { ReleaseProbePhaseSchema } from '../contract/probe-phase.ts';
import { operatorLine } from '../engine/command-output.ts';
import {
  ReleaseProbeFailure,
  semanticProbeFailure,
  transientTransportFailure,
} from '../release/probe-failure.ts';

const TRANSIENT_RETRY = { maxAttempts: 3, backoffMs: [250, 750], budgetMs: 3_000 };

type ChromiumResourcePolicy = 'document-only' | 'full-page';

/** Build the exact isolated verifier program; tests may supply a hermetic browser binary. */
export function chromiumPageVerificationScript(
  input: { url: string; resourcePolicy: ChromiumResourcePolicy },
  launch: { executablePath?: string; args?: string[] } = {},
): string {
  return [
    "import { chromium, errors } from 'playwright';",
    `const browser = await chromium.launch(${JSON.stringify({ headless: true, ...launch })});`,
    'try {',
    'try {',
    'const page = await browser.newPage();',
    ...(input.resourcePolicy === 'document-only'
      ? [
          "const blocked = new Set(['image','media','font']);",
          "await page.route('**/*', async route => blocked.has(route.request().resourceType()) ? route.abort('blockedbyclient') : route.continue());",
        ]
      : []),
    `const response = await page.goto(${JSON.stringify(input.url)}, {waitUntil:'domcontentloaded', timeout:15000});`,
    'if (!response?.ok()) process.exitCode = 70;',
    '} catch (error) {',
    /* One line of Playwright's own words: the call log after it would be read as the reason of another failure. */
    "console.error(String(error instanceof Error ? error.message : error).split('\\n')[0]);",
    'process.exitCode = error instanceof errors.TimeoutError ? 75 : 71;',
    '}',
    '} finally { await browser.close(); }',
  ].join('');
}

/**
 * One browser launch, navigation (15 s inside the script) and close. The bound
 * is the script's own navigation limit plus launch and shutdown, so a browser
 * that hangs cannot hold a release stage open.
 */
const CHROMIUM_SCRIPT_TIMEOUT_MS = 60_000;
const CHROMIUM_SCRIPT_MAX_OUTPUT_BYTES = 262_144;

function runChromiumScript(script: string, cwd: string) {
  return runFiniteCommand({
    argv: ['bun', '-e', script],
    cwd,
    environment: ambientEnvironmentWithoutInspector(),
    // A browser that outlives its script is a leak, not a helper.
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: CHROMIUM_SCRIPT_MAX_OUTPUT_BYTES } },
    timeoutMs: CHROMIUM_SCRIPT_TIMEOUT_MS,
  });
}

/**
 * Launches and closes the browser the Playwright installed under `cwd` asks for.
 *
 * A launch that fails prints what Playwright said and nothing else: the runtime's own report of
 * an uncaught error quotes the source around the throw, and the words of one failure there
 * would be read as the reason of another.
 */
function launchChromium(cwd: string) {
  return runChromiumScript(
    [
      "import { chromium } from 'playwright';",
      'try {',
      'const browser = await chromium.launch({headless:true});',
      'await browser.close();',
      '} catch (error) {',
      'console.error(error instanceof Error ? error.message : String(error));',
      'process.exit(1);',
      '}',
    ].join(''),
    cwd,
  );
}

/**
 * The download of one headless shell (110 to 126 MB packed) and its unpacking took 8 s on a
 * host with a fast link; the bound leaves a slow one room and still ends a download that stalls.
 */
const CHROMIUM_INSTALL_TIMEOUT_MS = 300_000;
/** Of each channel: the installer says what it downloads on one and why it failed on the other. */
const CHROMIUM_INSTALL_OUTPUT_TAIL = 1_200;

const PlaywrightManifestSchema = z.object({
  version: z.string().min(1),
  bin: z.union([z.string(), z.record(z.string(), z.string())]).optional(),
});

interface InstalledPlaywright {
  cli: string;
  version: string;
}

/** The command line and the version of the Playwright installed under `cwd`, from its own manifest. */
async function installedPlaywright(cwd: string): Promise<InstalledPlaywright> {
  let manifestPath: string;
  try {
    manifestPath = createRequire(path.join(cwd, 'package.json')).resolve(
      'playwright/package.json',
    );
  } catch (error) {
    throw new Error(`No playwright package resolves from ${cwd}`, { cause: error });
  }
  const manifest = PlaywrightManifestSchema.parse(
    JSON.parse(await readFile(manifestPath, 'utf8')),
  );
  const bin = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.playwright;
  if (!bin)
    throw new Error(
      `The playwright package at ${path.dirname(manifestPath)} names no command line`,
    );
  return { cli: path.join(path.dirname(manifestPath), bin), version: manifest.version };
}

function launchFailure(result: Awaited<ReturnType<typeof launchChromium>>): string {
  return commandText(result, 'stderr', { trim: true, invalid: 'replace' });
}

/**
 * Runs the installer of the Playwright under `cwd` for its headless shell, so the revision is
 * the one the package names and no second place states it; returns the seconds it took.
 *
 * The installer removes every browser that no installation known to it still uses, and it knows
 * an installation only once that installation ran it: a release whose browser was already on
 * the host never did, so the release that serves and the ones a rollback returns to can be
 * strangers to it. The removal is switched off for this command and the revisions other releases
 * launch stay where they are. The download gets a run scratch of its own, given back
 * afterwards, because an installer stopped at its bound leaves the part it fetched behind.
 *
 * `again` reinstalls a revision the cache already marks installed.
 */
async function runChromiumInstaller(
  playwright: InstalledPlaywright,
  cwd: string,
  again: boolean,
): Promise<number> {
  const started = performance.now();
  let result: Awaited<ReturnType<typeof runFiniteCommand>>;
  try {
    result = await withRunScratch({ prefix: 'devkit-chromium-install' }, (download) =>
      runFiniteCommand({
        argv: [
          'bun',
          playwright.cli,
          'install',
          'chromium',
          '--only-shell',
          ...(again ? ['--force'] : []),
        ],
        cwd,
        environment: ambientEnvironmentWithoutInspector({
          PLAYWRIGHT_SKIP_BROWSER_GC: '1',
          TMPDIR: download.root,
        }),
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: CHROMIUM_SCRIPT_MAX_OUTPUT_BYTES } },
        timeoutMs: CHROMIUM_INSTALL_TIMEOUT_MS,
      }),
    );
  } catch (error) {
    if (error instanceof CommandBoundError && error.code === 'timeout')
      throw new Error(
        `The Chromium of Playwright ${playwright.version} was not installed within ${CHROMIUM_INSTALL_TIMEOUT_MS / 1000} s`,
        { cause: error },
      );
    throw error;
  }
  if (result.exitCode !== 0) {
    const said = [
      commandText(result, 'stdout', { trim: true, invalid: 'replace' }),
      commandText(result, 'stderr', { trim: true, invalid: 'replace' }),
    ]
      .map((text) => stripVTControlCharacters(text).slice(-CHROMIUM_INSTALL_OUTPUT_TAIL))
      .filter((text) => text.length > 0)
      .join('\n');
    throw new Error(
      `The installer of Playwright ${playwright.version} could not install its Chromium (${result.exitCode === null ? `signal ${result.signal}` : `exit ${result.exitCode}`}): ${said}`,
    );
  }
  return (performance.now() - started) / 1000;
}

/**
 * Brings the browser of the Playwright under `cwd` onto the host, or throws with what stopped it.
 *
 * A browser that launches is left alone: no installer runs and nothing is downloaded. One that
 * does not is installed and launched again, so the release learns here, not from a later stage,
 * that the host still cannot run it. Where the launch still finds no executable the cache holds
 * a revision marked installed without its browser, which the installer skips, so that one
 * revision is installed again; a launch that fails for any other reason is not answered with a
 * second download.
 */
async function prepareChromium(id: string, cwd: string): Promise<void> {
  const first = await launchChromium(cwd);
  if (first.exitCode === 0) return;
  let playwright: InstalledPlaywright;
  try {
    playwright = await installedPlaywright(cwd);
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}, so its Chromium cannot be installed. The launch said: ${launchFailure(first)}`,
      { cause: error },
    );
  }
  operatorLine(
    `→ ${id}: this host cannot launch the Chromium of Playwright ${playwright.version}; running its installer`,
  );
  let seconds = await runChromiumInstaller(playwright, cwd, false);
  let result = await launchChromium(cwd);
  if (
    result.exitCode !== 0 &&
    launchFailure(result).includes("Executable doesn't exist")
  ) {
    operatorLine(
      `→ ${id}: the browser cache marks this revision installed and its executable is missing; installing it again`,
    );
    seconds += await runChromiumInstaller(playwright, cwd, true);
    result = await launchChromium(cwd);
  }
  if (result.exitCode !== 0)
    throw new Error(
      `Chromium launch failed after its installation: ${launchFailure(result)}`,
    );
  operatorLine(
    `→ ${id}: the Chromium of Playwright ${playwright.version} launches; its installer took ${seconds.toFixed(1)} s`,
  );
}

export function createChromiumPageProbe(input: {
  id: string;
  dependsOn?: string[];
  url: string;
  cwd: string;
  phase: ReleaseProbe['phase'];
  resourcePolicy?: 'document-only' | 'full-page';
}): ReleaseProbe {
  const config = z
    .strictObject({
      id: z.string().min(1),
      dependsOn: z.array(z.string().min(1)).default([]),
      url: z.url(),
      cwd: z.string().min(1),
      phase: ReleaseProbePhaseSchema,
      resourcePolicy: z.enum(['document-only', 'full-page']).default('document-only'),
    })
    .parse(input);
  return {
    id: config.id,
    dependsOn: config.dependsOn,
    phase: config.phase,
    retry: TRANSIENT_RETRY,
    prerequisites: [
      {
        id: `${config.id}-chromium`,
        requirement: 'required',
        remediation:
          'The release installs the Chromium headless shell its Playwright names: let the release process reach the Playwright download host, and install the shared libraries Chromium needs (`playwright install-deps chromium`)',
        prepare: (context) =>
          prepareChromium(config.id, `${context.releaseRoot}/${config.cwd}`),
        async check(context) {
          const result = await launchChromium(`${context.releaseRoot}/${config.cwd}`);
          if (result.exitCode !== 0) {
            throw new Error(`Chromium launch failed: ${launchFailure(result)}`);
          }
        },
      },
    ],
    async verify(context): Promise<ReleaseProbeAttemptDetail | undefined> {
      const script = chromiumPageVerificationScript(config);
      const result = await runChromiumScript(
        script,
        `${context.releaseRoot}/${config.cwd}`,
      );
      const { exitCode } = result;
      if (exitCode !== 0) {
        if (exitCode === 75) {
          throw transientTransportFailure({ message: 'Chromium navigation timed out' });
        }
        if (exitCode === 70) {
          throw semanticProbeFailure({ message: 'Chromium consumer smoke failed' });
        }
        const said = launchFailure(result).slice(0, 500);
        throw new ReleaseProbeFailure(
          'runtime',
          `Chromium consumer smoke failed${said ? `: ${said}` : ''}`,
        );
      }
      /* Verified, with nothing further to report about the attempt. */
      return undefined;
    },
  };
}
