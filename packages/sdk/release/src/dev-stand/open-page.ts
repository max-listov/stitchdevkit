import { type DevStandDeclaration, DevStandRunnerRefusal } from './contract.ts';
import {
  createDefaultDevStandHostDriver,
  type DevStandHostDriver,
} from './host-driver.ts';
import { logsDevStand } from './observe.ts';

/** The page a person opens when the stand is up. */
export interface DevStandPage {
  readonly roleId: string;
  /** Where a browser opens it. */
  readonly address: string;
  /** Where this machine asks for it. */
  readonly local: string;
}

const REDIRECTS = 5;
/* A dev server compiles the page when it is asked for the first time. */
const PAGE_TIMEOUT_MS = 120_000;
const LOG_LINES = 20;

/** What is wrong with the page at `local`, or `null`: a redirect to another address is not followed. */
async function pageProblem(
  driver: DevStandHostDriver,
  local: string,
): Promise<string | null> {
  let url = new URL('/', local);
  for (let step = 0; step <= REDIRECTS; step += 1) {
    const { status, location } = await driver.probeHttp(url.href, PAGE_TIMEOUT_MS);
    if (status === null) return `${url.href} did not answer`;
    if (status >= 500) return `${url.href} answered ${status}`;
    if (status < 300 || status >= 400 || !location) return null;
    const next = new URL(location, url);
    if (next.origin !== url.origin) return null;
    url = next;
  }
  return `${local} redirects more than ${REDIRECTS} times`;
}

/**
 * Open the page of a stand once, and give the address a person opens it at. A role is ready when one
 * path answers, and a redirect counts as an answer there, so the page behind it may still be an error.
 * `null` when the stand has no page or its role is not among those that were started.
 */
export async function openDevStandPage(input: {
  declaration: DevStandDeclaration;
  driver: DevStandHostDriver | undefined;
  page: DevStandPage | undefined;
  roles: readonly string[];
}): Promise<string | null> {
  if (input.page === undefined) return null;
  const { roleId, local, address } = input.page;
  if (input.roles.length > 0 && !input.roles.includes(roleId)) return null;
  const driver = input.driver ?? createDefaultDevStandHostDriver();
  const problem = await pageProblem(driver, local);
  if (problem === null) return address;
  const log = await logsDevStand({
    declaration: input.declaration,
    driver,
    roles: [roleId],
    lines: LOG_LINES,
  }).then(
    ({ output }) => output.trim(),
    // tolerates: the page is refused without the log, and the refusal says that it could not be read.
    (error) =>
      `(log unreadable: ${error instanceof Error ? error.message : String(error)})`,
  );
  throw new DevStandRunnerRefusal(
    'dev-stand-page-failed',
    `the roles run, but the page of "${roleId}" is an error: ${problem}. The last lines of its log:\n${log}`,
  );
}
