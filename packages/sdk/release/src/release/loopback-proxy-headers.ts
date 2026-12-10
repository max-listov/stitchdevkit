import { z } from 'zod';
import { CodedError } from '../../../src/coded-error.ts';
import { RequestHeadersSchema } from '../contract/http-headers.ts';

export interface LoopbackProxyHeaderOptions {
  protocol?: 'http' | 'https' | undefined;
}

/** Validated loopback proxy headers directly assignable to `Readonly<Record<string, string>>`. */
export type LoopbackProxyHeaders = {
  readonly Host: string;
  readonly 'X-Forwarded-Proto': 'http' | 'https';
};

const LoopbackProxyHostSchema = z
  .string()
  .min(1)
  .max(253)
  .regex(
    /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/u,
    'must be a valid DNS hostname without scheme, path, whitespace or wildcard',
  );

const LoopbackProxyProtocolSchema = z.enum(['http', 'https']);

/**
 * Build validated loopback proxy headers (`Host` and `X-Forwarded-Proto`) for probing a local
 * listener as the front proxy addresses it.
 */
export function loopbackProxyHeaders(
  domain: string,
  options?: LoopbackProxyHeaderOptions,
): LoopbackProxyHeaders {
  const parsedHost = LoopbackProxyHostSchema.safeParse(domain);
  if (!parsedHost.success) {
    throw new CodedError(
      'loopback-proxy-host-invalid',
      `loopback-proxy-host-invalid: invalid Host header domain ${JSON.stringify(domain)}: ${parsedHost.error.issues.map((issue) => issue.message).join('; ')}`,
    );
  }
  const parsedProtocol = LoopbackProxyProtocolSchema.safeParse(
    options?.protocol ?? 'http',
  );
  if (!parsedProtocol.success) {
    throw new CodedError(
      'loopback-proxy-protocol-invalid',
      'loopback-proxy-protocol-invalid: protocol must be "http" or "https"',
    );
  }
  const validated = RequestHeadersSchema.parse({
    Host: parsedHost.data,
    'X-Forwarded-Proto': parsedProtocol.data,
  });
  const validatedHost = validated.Host;
  if (validatedHost === undefined) {
    throw new CodedError(
      'loopback-proxy-host-invalid',
      'loopback-proxy-host-invalid: Host header missing after validation',
    );
  }
  return {
    Host: validatedHost,
    'X-Forwarded-Proto': parsedProtocol.data,
  };
}
