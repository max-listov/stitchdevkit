/**
 * Keep the contiguous part of a chronological page next to the requested boundary.
 * Only the adjacent record can be truncated. Every other omitted line remains reachable
 * from the returned cursor, including a short line behind one that did not fit.
 */
export function budgetTargetLogEntries<T>(
  entries: readonly T[],
  text: (entry: T) => string,
  maxBytes: number,
  newestFirst: boolean,
) {
  const kept: Array<{ entry: T; index: number; message: string; truncated: boolean }> =
    [];
  let returnedBytes = 0;
  let omittedBytes = 0;
  let full = false;
  for (let step = 0; step < entries.length; step++) {
    const index = newestFirst ? entries.length - 1 - step : step;
    const entry = entries[index];
    if (entry === undefined) continue;
    const message = text(entry);
    const size = Buffer.byteLength(message);
    if (!full && returnedBytes + size <= maxBytes) {
      kept.push({ entry, index, message, truncated: false });
      returnedBytes += size;
      continue;
    }
    full = true;
    if (kept.length > 0) {
      omittedBytes += size;
      continue;
    }
    // Streaming decoding holds back an incomplete code point at the byte boundary.
    const prefix = new TextDecoder('utf-8', { ignoreBOM: true }).decode(
      Buffer.from(message).subarray(0, maxBytes),
      { stream: true },
    );
    kept.push({ entry, index, message: prefix, truncated: true });
    returnedBytes = Buffer.byteLength(prefix);
    omittedBytes += size - returnedBytes;
  }
  if (newestFirst) kept.reverse();
  return { kept, returnedBytes, omittedBytes };
}
