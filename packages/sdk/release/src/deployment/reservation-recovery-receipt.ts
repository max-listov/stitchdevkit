import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import {
  type DeploymentReservationRecoveryReceipt,
  DeploymentReservationRecoveryRequestSchema,
} from './reservation-recovery-contract.ts';

export function deploymentReservationRecoveryReceiptFile(
  stateRoot: string,
  requestId: string,
) {
  DeploymentReservationRecoveryRequestSchema.shape.requestId.parse(requestId);
  return path.join(
    stateRoot,
    'deployment-reservation-recoveries',
    'receipts',
    `${requestId}.json`,
  );
}

export async function materializeReceipt(
  stateRoot: string,
  receipt: DeploymentReservationRecoveryReceipt,
) {
  const target = deploymentReservationRecoveryReceiptFile(
    stateRoot,
    receipt.request.requestId,
  );
  const bytes = `${JSON.stringify(receipt, null, 2)}\n`;
  const existing = await readFile(target, 'utf8').catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  if (existing !== null) {
    if (canonicalJson(JSON.parse(existing)) !== canonicalJson(receipt))
      throw new Error('reservation-recovery-receipt-conflict');
    return;
  }
  await writeFileAtomic(target, bytes, { mode: 0o640 });
}

export async function assertRecoveryReceiptAbsent(
  stateRoot: string,
  requestId: string,
): Promise<void> {
  const target = deploymentReservationRecoveryReceiptFile(stateRoot, requestId);
  try {
    await readFile(target);
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  throw new Error('reservation-recovery-receipt-conflict');
}
