import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { isMissing } from '../../../../src/fs-presence.ts';
import { nodeTargetRoot } from '../../../../src/node-target-root.ts';
import type { RunEnvelopePolicy } from '../../run/envelope.ts';

/**
 * Environment variable that overrides the default path to the host memory layout receipt,
 * letting standalone machines store their receipt anywhere without relying on `/var/lib/fleet/`.
 */
export const HOST_LAYOUT_RECEIPT_ENV = 'DEVKIT_HOST_LAYOUT_RECEIPT';

/**
 * Default path where a machine publishes its declared memory layout receipt when neither
 * `--layout` nor `DEVKIT_HOST_LAYOUT_RECEIPT` is set.
 */
export const HOST_LAYOUT_RECEIPT = '/var/lib/fleet/host-resources.json';

const MIB = 1024 * 1024;

/** Resolve the host layout receipt from override env or active node root (`/` unless staged). */
export function hostLayoutReceiptPath(
  targetRoot?: string,
  env: Record<string, string | undefined> = Bun.env,
): string {
  const configured = env[HOST_LAYOUT_RECEIPT_ENV]?.trim();
  if (configured && targetRoot === undefined) return path.resolve(configured);
  const receiptPath =
    configured && path.isAbsolute(configured) ? configured : HOST_LAYOUT_RECEIPT;
  const root = nodeTargetRoot({ targetRoot });
  return root === '/' ? receiptPath : path.join(root, receiptPath.slice(1));
}

/*
 * Read loosely on purpose. The receipt is another program's published contract and may grow
 * fields; what the envelope is judged by is the schema name, the layers' cgroups, roles and
 * memory ceilings.
 */
const HostLayoutLayerSchema = z.object({
  cgroup: z.string().startsWith('/'),
  role: z.string().min(1),
  memoryMaxBytes: z.number().int().positive().nullable().optional(),
});

const HostLayoutReceiptSchema = z.object({
  schema: z.literal('fleet-host-resources/v1'),
  layers: z.array(HostLayoutLayerSchema).min(1),
});
type HostLayoutReceipt = z.infer<typeof HostLayoutReceiptSchema>;

/** The machine's declared layout, or why there is none to judge by. */
export type HostLayout =
  | { status: 'declared'; file: string; receipt: HostLayoutReceipt }
  | {
      status: 'refused';
      reason: 'node-layout-undeclared' | 'node-layout-unreadable';
      detail: string;
    };

export async function readHostLayout(file: string): Promise<HostLayout> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (cause) {
    if (isMissing(cause)) {
      return {
        status: 'refused',
        reason: 'node-layout-undeclared',
        detail: `${file} is absent: the machine declares no memory layout, so whether the runs fit in it cannot be judged`,
      };
    }
    return {
      status: 'refused',
      reason: 'node-layout-unreadable',
      detail: `${file} cannot be read: ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (cause) {
    return {
      status: 'refused',
      reason: 'node-layout-unreadable',
      detail: `${file} is not JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  }
  const parsed = HostLayoutReceiptSchema.safeParse(json);
  if (!parsed.success) {
    return {
      status: 'refused',
      reason: 'node-layout-unreadable',
      detail: `${file} is not a fleet-host-resources/v1 receipt: ${parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'} ${issue.message}`)
        .join('; ')}`,
    };
  }
  return { status: 'declared', file, receipt: parsed.data };
}

export type LayoutFit =
  | { status: 'fits'; detail: string }
  | {
      status: 'refused';
      reason:
        | 'run-envelope-unplaced'
        | 'run-envelope-slice-undeclared'
        | 'run-envelope-slice-not-workload'
        | 'node-layout-slice-unbounded'
        | 'run-envelope-exceeds-layout';
      detail: string;
    };

/**
 * Whether the runs an envelope admits fit in the layer of the machine its slice is.
 *
 * The slice is the layer whose cgroup ends in it, and it has to be the layer declared for
 * workloads: a run placed in the reserve or in the people's own slice takes memory the layout
 * gave to something else. Every run together asks `budget.memoryMb × concurrentRuns`, and the
 * share they may hold is `placement.slicePercent` of the layer's ceiling (all of it when the
 * envelope names no share).
 */
export function judgeEnvelopeAgainstLayout(
  policy: RunEnvelopePolicy,
  layout: { file: string; receipt: HostLayoutReceipt },
): LayoutFit {
  const placement = policy.placement;
  if (placement === undefined) {
    return {
      status: 'refused',
      reason: 'run-envelope-unplaced',
      detail:
        'the envelope places its runs in no slice, so no layer of the machine holds them and the layout cannot judge them',
    };
  }
  const layer = layout.receipt.layers.find(
    (entry) => entry.cgroup.split('/').at(-1) === placement.slice,
  );
  if (layer === undefined) {
    return {
      status: 'refused',
      reason: 'run-envelope-slice-undeclared',
      detail: `${placement.slice} is no layer of ${layout.file} (${layout.receipt.layers.map((entry) => entry.cgroup).join(', ')})`,
    };
  }
  if (layer.role !== 'workload') {
    return {
      status: 'refused',
      reason: 'run-envelope-slice-not-workload',
      detail: `${placement.slice} is the ${layer.role} layer of ${layout.file}; runs belong in the workload layer`,
    };
  }
  if (layer.memoryMaxBytes === undefined || layer.memoryMaxBytes === null) {
    return {
      status: 'refused',
      reason: 'node-layout-slice-unbounded',
      detail: `${layout.file} gives ${placement.slice} no memory ceiling, so there is no share of it to judge the runs by`,
    };
  }
  const share = placement.slicePercent ?? 100;
  const requestedMb = policy.budget.memoryMb * policy.concurrentRuns;
  const shareMb = Math.floor((layer.memoryMaxBytes * share) / 100 / MIB);
  const said = `${policy.concurrentRuns} run(s) × ${policy.budget.memoryMb} MiB = ${requestedMb} MiB against ${shareMb} MiB, ${share}% of the ${Math.floor(layer.memoryMaxBytes / MIB)} MiB ${layout.file} gives ${placement.slice}`;
  if (requestedMb * MIB > (layer.memoryMaxBytes * share) / 100) {
    return { status: 'refused', reason: 'run-envelope-exceeds-layout', detail: said };
  }
  return { status: 'fits', detail: said };
}
