import { z } from 'zod';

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
 */
const LoopbackHttpUrlSchema = z.url().refine((value) => {
  const parsed = new URL(value);
  return (
    parsed.protocol === 'http:' &&
    (parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]')
  );
}, 'boot probe URL must be loopback HTTP');

const BootProbeTimeoutSchema = z.number().int().min(100).max(30_000);

const HttpBootProbeSchema = z.strictObject({
  kind: z.literal('http'),
  url: LoopbackHttpUrlSchema,
  timeoutMs: BootProbeTimeoutSchema,
});

const ApplicationStateBootProbeSchema = z.strictObject({
  kind: z.literal('application-state'),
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
  })
  .transform((value): { kind: 'http'; url: string; timeoutMs: number } => ({
    kind: 'http',
    ...value,
  }));

export const ManagedBootProbeSchema = z.union([
  HttpBootProbeSchema,
  ApplicationStateBootProbeSchema,
  ShortHttpBootProbeSchema,
]);
export type ManagedBootProbe = z.infer<typeof ManagedBootProbeSchema>;

/** One place turns a declared probe into the discriminated form used downstream. */
export function normalizeManagedBootProbe(
  probe: ManagedBootProbe | { url: string; timeoutMs: number },
): ManagedBootProbe {
  return ManagedBootProbeSchema.parse(probe);
}
