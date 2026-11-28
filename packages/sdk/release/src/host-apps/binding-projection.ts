import path from 'node:path';
import { z } from 'zod';
import { parseJsonOrNull, readTextOrNull } from '../../../src/index.ts';
import type { ProductionRuntimeTarget } from '../contract/runtime-manifest.ts';
import { ReleaseProcessBindingMapSchema } from '../process/process-binding.ts';
import type { HostAppRow } from './contract.ts';

export async function readProcessBindings(input: {
  runtimeRoot: string;
  activeReleaseSha: string;
}) {
  const metadataPath = path.join(
    input.runtimeRoot,
    'releases',
    input.activeReleaseSha,
    '.release.json',
  );
  const raw = await readTextOrNull(metadataPath);
  if (raw === null) return null;
  const parsed = z
    .object({
      processActivation: z
        .object({ bindings: ReleaseProcessBindingMapSchema })
        .loose()
        .nullable(),
    })
    .loose()
    .safeParse(parseJsonOrNull(raw));
  if (!parsed.success) return null;
  return parsed.data.processActivation?.bindings ?? null;
}

export function processBindingForTarget(input: {
  bindings: Awaited<ReturnType<typeof readProcessBindings>>;
  target: ProductionRuntimeTarget;
}): NonNullable<HostAppRow['binding']> | null {
  const names = [
    input.target.kind === 'pm2' ? input.target.processName : undefined,
    input.target.kind === 'systemd' ? input.target.operator?.process : undefined,
    input.target.id,
  ].filter((value): value is string => Boolean(value));
  const binding = names
    .map((name) => input.bindings?.[name])
    .find((value) => value !== undefined);
  if (!binding) return null;
  return {
    status: 'verified',
    releaseSha: binding.sha,
    releaseRoot: binding.releaseRoot,
    outputs: binding.outputs,
  };
}
