import { z } from 'zod';
import { RequestHeadersSchema } from './http-headers.ts';

/**
 * How a managed process proves it came up.
 *
 * The first form was the only form: a loopback HTTP URL. That works for a
 * server and forces everything else to become one — a queue worker, a bot or a
 * scheduled processor had to open a port and serve HTTP for the supervisor
 * alone. Under this project's own border rule a value you cannot fill in
 * without knowing where the code runs is a binding, and a port inside a URL is
 * exactly that, smuggled into a repository declaration.
 *
 * The second form reads the canonical application state the engine already
 * owns. It selects nothing: no path, no port, no command. The engine knows
 * where that file is because it put it there.
 *
 * The third form verifies process liveness directly from the systemd unit
 * (`active` / `running`) for non-HTTP services that do not declare a
 * `stateExporter` contract.
 */
const LoopbackHttpUrlSchema = z.url().refine((value) => {
  const parsed = new URL(value);
  return (
    parsed.protocol === 'http:' &&
    (parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]')
  );
}, 'boot probe URL must be loopback HTTP');

const BootProbeTimeoutSchema = z.number().int().min(100).max(30_000);

/** Safe HTTP header map for loopback boot and readiness probes (reuses RequestHeadersSchema with boot/dev-stand size bounds). */
export const HttpProbeHeadersSchema = RequestHeadersSchema.superRefine(
  (headers, context) => {
    const entries = Object.entries(headers);
    if (entries.length > 32) {
      context.addIssue({
        code: 'custom',
        message: 'HTTP probe headers must not exceed 32 entries',
      });
    }
    for (const [name, value] of entries) {
      if (name.length > 128) {
        context.addIssue({
          code: 'custom',
          path: [name],
          message: 'HTTP header name must not exceed 128 characters',
        });
      }
      if (value.length > 2_048) {
        context.addIssue({
          code: 'custom',
          path: [name],
          message: 'HTTP header value must not exceed 2048 characters',
        });
      }
    }
  },
);
export type HttpProbeHeaders = z.infer<typeof HttpProbeHeadersSchema>;

const HttpBootProbeSchema = z.strictObject({
  kind: z.literal('http'),
  url: LoopbackHttpUrlSchema,
  timeoutMs: BootProbeTimeoutSchema,
  headers: HttpProbeHeadersSchema.optional(),
});

const ApplicationStateBootProbeSchema = z.strictObject({
  kind: z.literal('application-state'),
  timeoutMs: BootProbeTimeoutSchema,
});

const ProcessBootProbeSchema = z.strictObject({
  kind: z.literal('process'),
  timeoutMs: BootProbeTimeoutSchema,
});

/**
 * The short form of an HTTP probe: a URL and a timeout, with no discriminant. It is read as HTTP, and
 * the boot binding stamps `kind: 'http'` downstream, so a unit declared either way renders the same
 * bytes and digest.
 */
const ShortHttpBootProbeSchema = z
  .strictObject({
    url: LoopbackHttpUrlSchema,
    timeoutMs: BootProbeTimeoutSchema,
    headers: HttpProbeHeadersSchema.optional(),
  })
  .transform(
    (
      value,
    ): {
      kind: 'http';
      url: string;
      timeoutMs: number;
      headers?: HttpProbeHeaders;
    } => ({
      kind: 'http',
      url: value.url,
      timeoutMs: value.timeoutMs,
      ...(value.headers !== undefined ? { headers: value.headers } : {}),
    }),
  );

export const ManagedBootProbeSchema = z.union([
  HttpBootProbeSchema,
  ApplicationStateBootProbeSchema,
  ProcessBootProbeSchema,
  ShortHttpBootProbeSchema,
]);
export type ManagedBootProbe = z.infer<typeof ManagedBootProbeSchema>;

/**
 * The third form, a role's own: the path its HTTP listener answers on, and nothing about where.
 * The port is not the repository's to write — the node issues it to the role, by the name the role
 * reads it from — so a declaration names the path and the release completes the address once the
 * issued port is known (`addressBootProbe`). A URL with a port in it is the first form, kept for
 * the lower level that knows its address; a preset writes this one.
 */
const HealthJsonPrimitiveSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
]);

const RoleHttpBootProbeSchema = z.strictObject({
  kind: z.literal('http'),
  path: z.string().startsWith('/').max(2_048),
  timeoutMs: BootProbeTimeoutSchema,
  json: z.record(z.string().min(1), HealthJsonPrimitiveSchema).optional(),
  headers: HttpProbeHeadersSchema.optional(),
});
type RoleHttpBootProbe = z.infer<typeof RoleHttpBootProbeSchema>;

/** What a declaration may write: an addressed probe, or a role's path the release addresses. */
export const DeclaredBootProbeSchema = z.union([
  HttpBootProbeSchema,
  ApplicationStateBootProbeSchema,
  ProcessBootProbeSchema,
  RoleHttpBootProbeSchema,
  ShortHttpBootProbeSchema,
]);
export type DeclaredBootProbe = z.infer<typeof DeclaredBootProbeSchema>;

/** Whether a declared probe is a role's path, still waiting for the port the node issues. */
export function isRoleHttpBootProbe(
  probe:
    | DeclaredBootProbe
    | { url: string; timeoutMs: number; headers?: HttpProbeHeaders },
): probe is RoleHttpBootProbe {
  return 'path' in probe;
}

/**
 * A declared probe with its address completed: a role's path on the loopback port the node issued
 * the role. The one place that address is made, for the unit a node keeps and the probe a release
 * runs, so the two cannot ask different ports. A role's path with no issued port is refused by
 * name: a release that guessed one would prove some other listener.
 */
export function addressBootProbe(
  probe:
    | DeclaredBootProbe
    | { url: string; timeoutMs: number; headers?: HttpProbeHeaders },
  issued: { process: string; variable: string | null; port: string | undefined },
): ManagedBootProbe {
  if (!isRoleHttpBootProbe(probe)) return normalizeManagedBootProbe(probe);
  if (issued.variable === null || issued.port === undefined)
    throw new Error(
      `role-port-unissued: ${issued.process} answers its readiness on ${probe.path} of the port the node issues it${issued.variable === null ? ', and it reads no port' : ` in ${issued.variable}`}, and this release holds no issued port for it. The node issues ports from its state (host-apps-profile.json or --node-state-root); a release without one cannot address the role`,
    );
  return ManagedBootProbeSchema.parse({
    kind: 'http',
    url: `http://127.0.0.1:${issued.port}${probe.path}`,
    timeoutMs: probe.timeoutMs,
    ...(probe.headers !== undefined ? { headers: { ...probe.headers } } : {}),
  });
}

/** One place turns a declared probe into the discriminated form used downstream. */
export function normalizeManagedBootProbe(
  probe:
    | ManagedBootProbe
    | { url: string; timeoutMs: number; headers?: HttpProbeHeaders },
): ManagedBootProbe {
  return ManagedBootProbeSchema.parse(probe);
}
