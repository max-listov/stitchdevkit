import path from 'node:path';
import { z } from 'zod';
import { UtcInstantSchema } from '../../../../src/wire-primitives.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../../engine/command.ts';
import type { RouteCertificateFiles } from './issued-certificate.ts';

/**
 * The one fact the route contract carried about TLS was `listeners[].tls: true`.
 *
 * While nginx was only observed that was tolerable — the certificate belonged to
 * the host and we asserted nothing about it. The moment the fragment became our
 * own derivation we started writing `ssl_certificate`, which means referring to
 * a file we do not own and whose existence we never checked. A fragment naming a
 * certificate that is not there fails `nginx -t` and takes the whole reload down
 * with it, neighbours included.
 *
 * The second half is worse: a renewer is a second writer to the same global
 * resource, on its own schedule, with its own reload that we neither trigger nor
 * see. Our neighbour fence would fire on a perfectly legitimate renewal unless it
 * is taught which changes are expected.
 */
const TlsCertificateOwnerSchema = z.enum([
  'node-owned',
  'external',
  'node-issued',
  'none',
]);

/*
 * The declaration shape lives with every other declaration, in `contract/routing`;
 * what lives here is reading a certificate and judging it.
 */

/*
 * `node-owned` claims the fact, not the issuance.
 *
 * DevKit does not become an ACME client here. It owns knowing that a certificate
 * exists and when it stops being valid; obtaining one stays outside this
 * boundary, and a node that says `node-owned` is saying "these bytes are mine to
 * point at", not "I will go and get them". The owners:
 *  - node-owned: the node points at these files and reports their validity; it does not issue them;
 *  - external: a renewer owns the bytes and their schedule; the node reads them and expects them to change;
 *  - node-issued: certbot of the node holds them, asked for by `devkit setup` and renewed by its own timer;
 *  - none: this route serves no TLS, which is a declaration and not an omission.
 */

const RouteCertificateStateSchema = z.enum([
  'not-required',
  'valid',
  'expiring',
  'expired',
  'missing',
  'unreadable',
]);
type RouteCertificateState = z.infer<typeof RouteCertificateStateSchema>;

export const RouteCertificateStatusSchema = z.strictObject({
  schema: z.literal('route-certificate/v1'),
  owner: TlsCertificateOwnerSchema,
  certificateFile: z.string().nullable(),
  state: RouteCertificateStateSchema,
  notAfter: UtcInstantSchema.nullable(),
  daysRemaining: z.number().int().nullable(),
});
export type RouteCertificateStatus = z.infer<typeof RouteCertificateStatusSchema>;

/** Long enough that a renewal has already failed several times by the time it shows. */
const DEFAULT_CERTIFICATE_WARNING_DAYS = 21;

/*
 * What the node does when a certificate runs out, decided rather than defaulted.
 *
 * An expiry refuses the *next* installation of that deployment's fragment and never
 * touches the one already serving. Tearing a live route down because a
 * certificate expired converts a warning into an outage, and the route that is
 * already installed is not made worse by our leaving it alone. The warning is
 * visible in the snapshot and in the locator long before it becomes a refusal:
 *  - expiring: reported in the snapshot and the locator; installs normally;
 *  - expired: refuses to install a fragment for that deployment, naming the certificate;
 *  - expired: never stops, retires or reloads away a route that is already serving.
 */

export interface CertificateReader {
  read(
    file: string,
  ): Promise<
    { status: 'ok'; notAfter: string } | { status: 'missing' } | { status: 'unreadable' }
  >;
}

export function createOpensslCertificateReader(): CertificateReader {
  return {
    async read(file) {
      const outcome = await runStageCommand({
        command: 'openssl',
        args: ['x509', '-in', file, '-noout', '-enddate'],
        cwd: '/',
        pathPolicy: 'bounded-system',
        descendants: 'terminate-after-leader',
        timeoutMs: STAGE_QUERY_TIMEOUT_MS,
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
      });
      if (outcome.exitCode !== 0) {
        return /no such file|cannot load|does not exist/i.test(
          `${outcome.stdout}${outcome.stderr}`,
        )
          ? { status: 'missing' }
          : { status: 'unreadable' };
      }
      const value = /notAfter=(.+)/.exec(outcome.stdout)?.[1]?.trim();
      const parsed = value ? new Date(value) : null;
      if (!parsed || Number.isNaN(parsed.getTime())) return { status: 'unreadable' };
      return { status: 'ok', notAfter: parsed.toISOString() };
    },
  };
}

/** Whether the certificate in a file stands for a name. */
export async function certificateCovers(file: string, domain: string): Promise<boolean> {
  const outcome = await runStageCommand({
    command: 'openssl',
    args: ['x509', '-in', file, '-noout', '-checkhost', domain],
    cwd: '/',
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  /* Older openssl exits 0 whatever it found, so the words decide. */
  return / does match certificate/.test(outcome.stdout);
}

const DAY_MS = 24 * 60 * 60 * 1_000;

/** Read the certificate a route names, before anything is written. */
export async function inspectRouteCertificate(input: {
  tls: RouteCertificateFiles;
  requiresTls: boolean;
  reader?: CertificateReader;
  warningDays?: number;
  now?: () => Date;
}): Promise<RouteCertificateStatus> {
  const absent = (state: RouteCertificateState): RouteCertificateStatus =>
    RouteCertificateStatusSchema.parse({
      schema: 'route-certificate/v1',
      owner: input.tls.owner,
      certificateFile: null,
      state,
      notAfter: null,
      daysRemaining: null,
    });
  if (!input.requiresTls || input.tls.owner === 'none') return absent('not-required');
  const reader = input.reader ?? createOpensslCertificateReader();
  const outcome = await reader.read(input.tls.certificateFile);
  if (outcome.status !== 'ok') {
    return RouteCertificateStatusSchema.parse({
      schema: 'route-certificate/v1',
      owner: input.tls.owner,
      certificateFile: input.tls.certificateFile,
      state: outcome.status,
      notAfter: null,
      daysRemaining: null,
    });
  }
  const now = (input.now ?? (() => new Date()))().getTime();
  const notAfter = new Date(outcome.notAfter).getTime();
  const daysRemaining = Math.floor((notAfter - now) / DAY_MS);
  const warningDays = input.warningDays ?? DEFAULT_CERTIFICATE_WARNING_DAYS;
  return RouteCertificateStatusSchema.parse({
    schema: 'route-certificate/v1',
    owner: input.tls.owner,
    certificateFile: input.tls.certificateFile,
    state:
      notAfter <= now ? 'expired' : daysRemaining <= warningDays ? 'expiring' : 'valid',
    notAfter: new Date(notAfter).toISOString(),
    daysRemaining,
  });
}

/**
 * The paths a renewer is allowed to move under us.
 *
 * Their directories are included because a renewal replaces a whole lineage
 * directory far more often than it rewrites one file in place. Everything else
 * outside the owned include root stays foreign, and still blocks the reload.
 */
export function certificatePathsExpectedToChange(
  tls: RouteCertificateFiles | null | undefined,
): string[] {
  if (!tls || tls.owner === 'none') return [];
  return [
    tls.certificateFile,
    tls.keyFile,
    path.dirname(tls.certificateFile),
    path.dirname(tls.keyFile),
  ].filter((value, index, values) => values.indexOf(value) === index);
}

/** One line for a person reading a snapshot. */
export function describeRouteCertificate(status: RouteCertificateStatus): string {
  if (status.state === 'not-required') return 'no TLS';
  const where = status.certificateFile ?? '(no path)';
  if (status.notAfter === null) return `${status.state}: ${where}`;
  return `${status.state}: ${where} until ${status.notAfter} (${status.daysRemaining}d)`;
}

/** One key for one route's certificate, shared by the snapshot and the locator. */
export function routeCertificateKey(input: {
  projectId: string;
  deploymentId: string;
  environment: string;
  routeId: string;
}): string {
  return [input.projectId, input.deploymentId, input.environment, input.routeId].join(
    '/',
  );
}
