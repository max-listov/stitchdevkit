import { createHash } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';
import { z } from 'zod';

const MAX_SAMPLES = 3;
const MAX_TEXT_BYTES = 160;

/** One diagnostic line carries no terminal control sequences and bounded UTF-8 text. */
function text(value: string): string {
  const plain = stripVTControlCharacters(value).replace(/\p{Cc}/gu, ' ');
  let end = Math.min(plain.length, MAX_TEXT_BYTES);
  while (Buffer.byteLength(plain.slice(0, end)) > MAX_TEXT_BYTES) end -= 1;
  return plain.slice(0, end);
}

/** Hash full issue trees, including nested union errors and non-JSON bounds such as bigint. */
function issueFingerprint(value: unknown): string {
  const hash = createHash('sha256');
  const ancestors = new WeakSet<object>();
  function visit(item: unknown): void {
    hash.update(`${typeof item}:`);
    if (item === null || typeof item !== 'object') {
      hash.update(JSON.stringify(String(item)));
      return;
    }
    if (ancestors.has(item)) {
      hash.update('circular;');
      return;
    }
    ancestors.add(item);
    if (Array.isArray(item)) {
      hash.update('[');
      for (const entry of item) visit(entry);
      hash.update(']');
    } else {
      hash.update('{');
      for (const key of Object.keys(item).sort()) {
        hash.update(JSON.stringify(key));
        visit(Reflect.get(item, key));
      }
      hash.update('}');
    }
    ancestors.delete(item);
  }
  visit(value);
  return hash.digest('hex');
}

function describe(error: unknown) {
  if (error instanceof z.ZodError) {
    return {
      fingerprint: issueFingerprint(error.issues),
      code: 'schema-invalid',
      issueCount: error.issues.length,
      samples: error.issues.slice(0, MAX_SAMPLES).map((issue) => ({
        code: issue.code,
        path: text(issue.path.map(String).join('.')),
        message: text(issue.message),
      })),
    };
  }
  const name = error instanceof Error ? error.name : typeof error;
  const message = error instanceof Error ? error.message : String(error);
  return {
    fingerprint: issueFingerprint({ name, message }),
    code: text(name),
    issueCount: 1,
    samples: [{ code: text(name), path: '', message: text(message) }],
  };
}

type Diagnostic = {
  event: 'node-release-wakeup-pending' | 'node-release-wakeup-recovered';
  fingerprint: string;
  firstSeen: string;
  lastSeen: string;
  attempts: number;
  settled?: boolean;
  code?: string;
  issueCount?: number;
  samples?: { code: string; path: string; message: string }[];
};

/** Bounded first cause, counted repeats and one recovery; retry/ack ownership stays in wakeup. */
export function createReleaseWakeupDiagnostics(
  write: (event: Diagnostic) => void = (event) => console.error(JSON.stringify(event)),
  now: () => Date = () => new Date(),
) {
  let pending: { fingerprint: string; firstSeen: string; attempts: number } | null = null;
  return {
    failed(error: unknown, options?: { settled?: boolean }) {
      const detail = describe(error);
      const at = now().toISOString();
      const repeated = pending?.fingerprint === detail.fingerprint;
      pending =
        repeated && pending
          ? { ...pending, attempts: pending.attempts + 1 }
          : { fingerprint: detail.fingerprint, firstSeen: at, attempts: 1 };
      write({
        event: 'node-release-wakeup-pending',
        ...pending,
        lastSeen: at,
        ...(options?.settled ? { settled: true } : {}),
        code: detail.code,
        issueCount: detail.issueCount,
        ...(repeated ? {} : { samples: detail.samples }),
      });
    },
    recovered() {
      if (!pending) return;
      write({
        event: 'node-release-wakeup-recovered',
        ...pending,
        lastSeen: now().toISOString(),
      });
      pending = null;
    },
  };
}
