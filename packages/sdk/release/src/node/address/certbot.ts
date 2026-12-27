import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  boundedEngineCommandPath,
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
  type StageCapture,
} from '../../engine/command.ts';

/** An authority answers within seconds; a queue of its own takes minutes at worst. */
const ISSUE_TIMEOUT_MS = 5 * 60_000;
const DETAIL_MAX_CHARS = 1_000;

export interface CertificateRequest {
  /** The name certbot keeps the certificate under. */
  readonly name: string;
  readonly domains: readonly string[];
  /** Where nginx answers the challenges from, now and at every renewal. */
  readonly root: string;
  /** The nginx that serves the certificate, told to read it again after each renewal. */
  readonly nginx: string;
}

export type CertificateRequestOutcome =
  | { readonly status: 'issued' }
  | { readonly status: 'missing' }
  | { readonly status: 'refused'; readonly detail: string };

/**
 * The arguments certbot is given. It keeps them with the certificate and repeats them itself at every
 * renewal, so the reload of nginx is among them: without it nginx would serve the old bytes until its
 * next restart. The authority, an account and a key type a machine wants otherwise stay in its `cli.ini`.
 */
export function certbotArguments(request: CertificateRequest): string[] {
  return [
    'certonly',
    '--non-interactive',
    '--agree-tos',
    '--register-unsafely-without-email',
    '--webroot',
    '--webroot-path',
    request.root,
    '--cert-name',
    request.name,
    '--keep-until-expiring',
    '--renew-with-new-domains',
    '--deploy-hook',
    `${request.nginx} -s reload`,
    ...request.domains.flatMap((domain) => ['--domain', domain]),
  ];
}

/** What certbot said went wrong, without the lines that say where its logs are. */
export function certbotRefusal(output: string): string {
  const said = output
    .split('\n')
    .map((line) => line.trim())
    .filter(
      (line) =>
        line !== '' && !/^(Saving debug log|Ask for help|See the logfile)/.test(line),
    )
    .join(' ');
  return said.slice(-DETAIL_MAX_CHARS) || 'certbot named no reason';
}

export async function requestCertificate(
  request: CertificateRequest,
): Promise<CertificateRequestOutcome> {
  const certbot = Bun.which('certbot', { PATH: boundedEngineCommandPath() });
  if (certbot === null) return { status: 'missing' };
  const outcome = await runStageCommand({
    command: certbot,
    args: certbotArguments(request),
    cwd: '/',
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    timeoutMs: ISSUE_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  return outcome.exitCode === 0
    ? { status: 'issued' }
    : {
        status: 'refused',
        detail: certbotRefusal(`${outcome.stdout}\n${outcome.stderr}`),
      };
}

/** Where certbot keeps what it repeats at every renewal, a file to a certificate. */
const RENEWAL_ROOT = '/etc/letsencrypt/renewal';

/**
 * Have certbot forget a certificate this node asked for: one whose challenges lie where the node puts
 * them. A certificate somebody asked for themselves is left alone, and one that is gone needs nothing.
 */
export async function removeCertificate(input: {
  readonly name: string;
  readonly root: string;
  readonly capture?: StageCapture;
  readonly renewalRoot?: string;
}): Promise<void> {
  const file = path.join(input.renewalRoot ?? RENEWAL_ROOT, `${input.name}.conf`);
  if (!(await Bun.file(file).exists())) return;
  const places = (await readFile(file, 'utf8'))
    .split('\n')
    .map((line) => line.split('=')[1]?.trim().replace(/,$/, ''));
  if (!places.includes(input.root)) return;
  const outcome = await (input.capture ?? runStageCommand)({
    command: 'certbot',
    args: ['delete', '--non-interactive', '--cert-name', input.name],
    cwd: '/',
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  if (outcome.exitCode !== 0)
    throw new Error(
      `site-certificate-not-removed: certbot kept ${input.name}: ${certbotRefusal(`${outcome.stdout}\n${outcome.stderr}`)}`,
    );
}
