import {
  closeSync,
  fchmodSync,
  openSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { orNullWhenAbsentSync, readdirOrEmptySync } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { UtcInstantSchema } from '../../../src/wire-primitives.ts';
import { ensurePrivateDirSync } from './restart-seal.ts';

/**
 * Journal of desktop-dev supervision facts (`dev-<YYYY-MM-DD>.jsonl`, one JSON object per line,
 * retained for 21 days by default). Facts are recorded by the actor that performed the transition.
 */
const DEFAULT_RETENTION_DAYS = 21;
const DEFAULT_PRODUCER_NAME = 'desktop-dev';

export const DevFactEventSchema = z.strictObject({
  schemaVersion: z.literal(1),
  eventId: z.uuid(),
  occurredAt: UtcInstantSchema,
  monotonicMs: z.number().nonnegative(),
  sequence: z.number().int().positive(),
  producer: z.strictObject({
    name: z.string().min(1),
    instance: z.uuid(),
  }),
  type: z.enum(['service_started', 'stage_failed', 'service_stopped']),
  lineageId: z.string().min(1),
  attemptId: z.string().min(1),
  attemptOrdinal: z.number().int().nonnegative(),
  recovery: z.enum(['none', 'retried']),
  stage: z.string().min(1),
  code: z.string().regex(/^[A-Z][A-Z0-9_]*$/u),
  reason: z.string().nullable(),
  metrics: z.record(z.string(), z.number()),
});
export type DevFactEvent = z.infer<typeof DevFactEventSchema>;

export type DevFact = Pick<
  DevFactEvent,
  'type' | 'lineageId' | 'attemptId' | 'attemptOrdinal' | 'recovery' | 'stage' | 'code'
> & {
  readonly reason?: string | null;
  readonly metrics?: Readonly<Record<string, number>>;
};

export interface DevEventJournal {
  record(fact: DevFact): DevFactEvent;
}

export interface DevEventJournalOptions {
  readonly now?: () => Date;
  readonly producerName?: string;
  readonly retentionDays?: number;
}

export function createDevEventJournal(
  root: string,
  options: DevEventJournalOptions = {},
): DevEventJournal {
  const now = options.now ?? (() => new Date());
  const producerName = options.producerName ?? DEFAULT_PRODUCER_NAME;
  const retentionMs = (options.retentionDays ?? DEFAULT_RETENTION_DAYS) * 86_400_000;
  const instance = crypto.randomUUID();
  let sequence = 0;
  let retentionDay: string | null = null;

  function enforceRetention(day: string, at: Date): void {
    if (retentionDay === day) return;
    for (const name of readdirOrEmptySync(root)) {
      if (!name.startsWith('dev-') || !name.endsWith('.jsonl')) continue;
      const file = path.join(root, name);
      const metadata = orNullWhenAbsentSync(() => statSync(file));
      if (metadata !== null && at.getTime() - metadata.mtimeMs > retentionMs) {
        rmSync(file, { force: true });
      }
    }
    retentionDay = day;
  }

  return {
    record(fact) {
      const at = now();
      sequence += 1;
      const event = DevFactEventSchema.parse({
        schemaVersion: 1,
        eventId: crypto.randomUUID(),
        occurredAt: at.toISOString(),
        monotonicMs: performance.now(),
        sequence,
        producer: { name: producerName, instance },
        ...fact,
        reason: fact.reason ?? null,
        metrics: fact.metrics ? { ...fact.metrics } : {},
      });
      const day = at.toISOString().slice(0, 10);
      ensurePrivateDirSync(root);
      enforceRetention(day, at);
      const filePath = path.join(root, `dev-${day}.jsonl`);
      const fd = openSync(filePath, 'a', 0o600);
      try {
        fchmodSync(fd, 0o600);
        writeFileSync(fd, `${JSON.stringify(event)}\n`);
      } finally {
        closeSync(fd);
      }
      return event;
    },
  };
}

/** Parse JSONL fact lines against `DevFactEventSchema`, counting rejected malformed lines. */
export function readDevFacts(lines: readonly string[]): {
  readonly facts: DevFactEvent[];
  readonly rejected: number;
} {
  const facts: DevFactEvent[] = [];
  let rejected = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    const value = parseJsonOrNull(line);
    const parsed = DevFactEventSchema.safeParse(value);
    if (parsed.success) facts.push(parsed.data);
    else rejected += 1;
  }
  return { facts, rejected };
}
