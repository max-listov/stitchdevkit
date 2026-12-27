import { open, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { orNullWhenAbsent } from '../../../../src/fs-presence.ts';
import { RuntimeIdSchema } from '../../contract/runtime-owner.ts';
import { RuntimeLogSliceSchema } from '../owner/owner-outcomes.ts';
import { redactRuntimeText } from '../target/endpoints.ts';

export async function readRuntimeLog(input: {
  stateRoot: string;
  operationId: string;
  actionId: string;
  after?: string;
  maxBytes: number;
  maxLines: number;
  secrets?: readonly string[];
}) {
  const operationId = z.uuid().parse(input.operationId);
  const actionId = RuntimeIdSchema.parse(input.actionId);
  const file = path.join(
    path.resolve(input.stateRoot),
    'runtime-owner',
    'runs',
    operationId,
    actionId,
    'run.log',
  );
  const attributes = await orNullWhenAbsent(() => stat(file));
  if (!attributes)
    return RuntimeLogSliceSchema.parse({
      schema: 'runtime-log-slice/v1',
      status: 'not-found',
    });
  const offset = input.after ? Number(input.after.slice(2)) : 0;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > attributes.size)
    return RuntimeLogSliceSchema.parse({ schema: 'runtime-log-slice/v1', status: 'gap' });
  const length = Math.min(input.maxBytes, attributes.size - offset);
  const buffer = Buffer.alloc(length);
  const handle = await open(file, 'r');
  try {
    await handle.read(buffer, 0, length, offset);
  } finally {
    await handle.close();
  }
  const text = buffer.toString('utf8');
  const rawLines = text.split(/\r?\n/);
  const selected = rawLines.filter((line) => line.length > 0).slice(0, input.maxLines);
  const lines = selected.map((line) => redactRuntimeText(line, input.secrets ?? []));
  const consumed = selected.reduce(
    (bytes, line) => bytes + Buffer.byteLength(line) + 1,
    0,
  );
  return RuntimeLogSliceSchema.parse({
    schema: 'runtime-log-slice/v1',
    status: 'ok',
    operationId,
    actionId,
    lines,
    cursor: `b:${Math.min(offset + consumed, offset + length)}`,
    byteLength: Math.min(consumed, length),
  });
}
