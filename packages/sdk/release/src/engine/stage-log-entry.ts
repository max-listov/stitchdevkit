import { MAX_RELEASE_LOG_SLICE_BYTES } from '../node/read/read-inputs.ts';
import type { StageLogEntry } from '../release/log-artifact-contract.ts';

const TEXT_TRUNCATED = '\n[stage log text truncated]';

function line(entry: StageLogEntry): string {
  return `${JSON.stringify(entry)}\n`;
}

/** JSON escaping and UTF-8 are counted together with the actual record metadata. */
function fittingPrefix(entry: StageLogEntry, suffix = ''): string {
  let low = 0;
  let high = Math.min(entry.text.length, MAX_RELEASE_LOG_SLICE_BYTES);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const bytes = Buffer.byteLength(
      line({ ...entry, text: entry.text.slice(0, middle) + suffix }),
    );
    if (bytes <= MAX_RELEASE_LOG_SLICE_BYTES) low = middle;
    else high = middle - 1;
  }
  const before = entry.text.charCodeAt(low - 1);
  const after = entry.text.charCodeAt(low);
  const end =
    before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff
      ? low - 1
      : low;
  if (end === 0) throw new Error('Stage log metadata exceeds the reader entry budget');
  return entry.text.slice(0, end);
}

/** Output is losslessly fragmented; a structural verdict is emitted exactly once. */
export function serializeStageLogEntry(entry: StageLogEntry): {
  lines: string[];
  sourceBytes: number;
  truncated: boolean;
} {
  const original = line(entry);
  const originalBytes = Buffer.byteLength(original);
  if (originalBytes <= MAX_RELEASE_LOG_SLICE_BYTES) {
    return { lines: [original], sourceBytes: originalBytes, truncated: false };
  }
  if (entry.type !== 'output') {
    const marked = { ...entry, fragment: true };
    const text = fittingPrefix(marked, TEXT_TRUNCATED) + TEXT_TRUNCATED;
    return {
      lines: [line({ ...marked, text })],
      sourceBytes: originalBytes,
      truncated: true,
    };
  }
  const lines: string[] = [];
  let rest = entry.text;
  while (rest) {
    const remainder = { ...entry, text: rest };
    const complete = line(remainder);
    if (Buffer.byteLength(complete) <= MAX_RELEASE_LOG_SLICE_BYTES) {
      lines.push(complete);
      break;
    }
    const fragment = { ...remainder, fragment: true };
    const text = fittingPrefix(fragment);
    lines.push(line({ ...fragment, text }));
    rest = rest.slice(text.length);
  }
  return {
    lines,
    sourceBytes: lines.reduce((bytes, value) => bytes + Buffer.byteLength(value), 0),
    truncated: false,
  };
}
