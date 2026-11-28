import { z } from 'zod';
import { RuntimeIdSchema } from '../../contract/runtime-owner.ts';

export const RuntimeEndpointBindingSchema = z.strictObject({
  runId: z.uuid(),
  actionId: RuntimeIdSchema,
  endpointId: RuntimeIdSchema,
  leaseId: z.uuid().nullable(),
  host: z.string().min(1).max(253),
  port: z.number().int().min(1).max(65_535),
  path: z.string().startsWith('/'),
  exposure: z.enum(['localhost', 'tailnet', 'public']),
});
type RuntimeEndpointBinding = z.infer<typeof RuntimeEndpointBindingSchema>;

export const RuntimeOpenChoiceSchema = z.strictObject({
  schema: z.literal('runtime-open-choice/v1'),
  runId: z.uuid(),
  endpointId: RuntimeIdSchema,
  viewer: z.enum(['browser', 'copy']),
  url: z.url(),
});

export function runtimeOpenChoice(input: {
  binding: RuntimeEndpointBinding;
  expectedRunId: string;
  expectedLeaseId: string | null;
  viewer: 'browser' | 'copy';
  allowedHosts: ReadonlySet<string>;
}) {
  const binding = RuntimeEndpointBindingSchema.parse(input.binding);
  if (binding.runId !== input.expectedRunId)
    throw new Error('runtime-endpoint-run-mismatch');
  if (binding.leaseId !== input.expectedLeaseId)
    throw new Error('runtime-endpoint-lease-mismatch');
  if (!input.allowedHosts.has(binding.host))
    throw new Error('runtime-endpoint-host-not-declared');
  const origin = `http:${'//'}${binding.host}:${binding.port}`;
  const url = new URL(binding.path, origin);
  if (url.pathname !== binding.path || url.username || url.password)
    throw new Error('runtime-endpoint-path-invalid');
  return RuntimeOpenChoiceSchema.parse({
    schema: 'runtime-open-choice/v1',
    runId: binding.runId,
    endpointId: binding.endpointId,
    viewer: input.viewer,
    url: url.toString(),
  });
}

export function redactRuntimeText(value: string, secrets: readonly string[]): string {
  return secrets.reduce(
    (redacted, secret) =>
      secret.length === 0 ? redacted : redacted.split(secret).join('[REDACTED]'),
    value,
  );
}
