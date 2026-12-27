import path from 'node:path';
import type { RouteTlsDeclaration } from '../../contract/routing.ts';

/** Where certbot keeps the certificate it renews, one directory for a name given at the issue. */
const ISSUED_CERTIFICATE_ROOT = '/etc/letsencrypt/live';

/** The certificate of a route as nginx is told it: no owner, or the two files. */
export type RouteCertificateFiles =
  | Extract<RouteTlsDeclaration, { owner: 'none' }>
  | {
      readonly owner: Exclude<RouteTlsDeclaration['owner'], 'none'>;
      readonly certificateFile: string;
      readonly keyFile: string;
    };

/** One certificate stands for every name of the route, and it is called by the first of them. */
export function issuedCertificateName(domains: readonly string[]): string {
  const name = [...domains].sort()[0];
  if (name === undefined || name.startsWith('*.'))
    throw new Error(
      `route-certificate-not-issuable: ${name ?? 'a route without a name'} needs a certificate that a web server cannot ask for; name its files with tls.owner external`,
    );
  return name;
}

/**
 * The files behind a declaration. A project that lets the node issue its certificate names no file: the node
 * asks for the certificate by the names of the route, so it finds it by them too.
 */
export function routeCertificateFiles(
  tls: RouteTlsDeclaration,
  domains: readonly string[],
): RouteCertificateFiles {
  if (tls.owner !== 'node-issued') return tls;
  const directory = path.join(ISSUED_CERTIFICATE_ROOT, issuedCertificateName(domains));
  return {
    owner: tls.owner,
    certificateFile: path.join(directory, 'fullchain.pem'),
    keyFile: path.join(directory, 'privkey.pem'),
  };
}
