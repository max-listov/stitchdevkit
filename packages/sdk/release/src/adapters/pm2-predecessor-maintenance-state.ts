import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import {
  canonicalDigest,
  canonicalJson,
  isMissing,
  mkdirExactMode,
} from '../../../src/index.ts';
import { createReleaseLayout } from '../engine/layout.ts';
import type { ReleaseOptions } from '../engine/options-schema.ts';
import {
  type Pm2PredecessorMaintenanceReceipt,
  Pm2PredecessorMaintenanceReceiptSchema,
  type Pm2PredecessorMaintenanceRequest,
} from './pm2-predecessor-maintenance-contract.ts';

export function maintenanceReceiptPath(options: ReleaseOptions, id: string) {
  return path.join(
    createReleaseLayout(options).stateRoot,
    'runtime/pm2-predecessor-maintenance',
    `${id}.json`,
  );
}

export async function readMaintenanceReceipt(
  options: ReleaseOptions,
  request: Pm2PredecessorMaintenanceRequest,
) {
  let text: string;
  try {
    text = await readFile(maintenanceReceiptPath(options, request.id), 'utf8');
  } catch (cause) {
    if (isMissing(cause)) return null;
    throw cause;
  }
  const receipt = Pm2PredecessorMaintenanceReceiptSchema.parse(JSON.parse(text));
  if (
    receipt.requestDigest !== canonicalDigest(request) ||
    canonicalJson(receipt.request) !== canonicalJson(request) ||
    receipt.processes.length !== request.processes.length ||
    receipt.processes.some((row, index) => row.name !== request.processes[index]?.name)
  )
    throw new Error('pm2-maintenance-receipt-identity-mismatch');
  return receipt;
}

export async function persistMaintenanceReceipt(
  options: ReleaseOptions,
  receipt: Pm2PredecessorMaintenanceReceipt,
) {
  receipt.updatedAt = new Date().toISOString();
  const file = maintenanceReceiptPath(options, receipt.request.id);
  await mkdirExactMode(path.dirname(file), { recursive: true, mode: 0o750 });
  await writeFileAtomic(
    file,
    `${JSON.stringify(Pm2PredecessorMaintenanceReceiptSchema.parse(receipt), null, 2)}\n`,
    { mode: 0o600 },
  );
}
