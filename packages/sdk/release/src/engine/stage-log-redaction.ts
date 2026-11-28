const REDACTED = '[redacted]';

/** Literal, longest-first matches share one policy across streaming and complete text. */
export class StageLogRedaction {
  private readonly secrets: string[];
  private readonly pattern: RegExp | null;
  readonly carryReserve: number;

  constructor(secrets: readonly string[]) {
    this.secrets = [...new Set(secrets)]
      .filter((secret) => secret.length >= 4)
      .sort((left, right) => right.length - left.length);
    this.pattern = this.secrets.length
      ? new RegExp(
          this.secrets
            .map((secret) => secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
            .join('|'),
          'gu',
        )
      : null;
    // An incomplete value stays available even when it exceeds the usual carry reserve.
    this.carryReserve =
      Math.max(4_096, ...this.secrets.map((secret) => secret.length)) - 1;
  }

  redact(text: string): string {
    return this.pattern ? text.replace(this.pattern, REDACTED) : text;
  }

  /** Keep incomplete secrets and never cut through a complete replacement or UTF-16 pair. */
  prefixEnd(text: string, requestedEnd: number): number {
    let end = requestedEnd;
    for (const secret of this.secrets) {
      for (
        let length = Math.min(secret.length - 1, text.length);
        length > text.length - end;
        length--
      ) {
        if (text.endsWith(secret.slice(0, length))) {
          end = text.length - length;
          break;
        }
      }
    }
    if (this.pattern) {
      for (const match of text.matchAll(this.pattern)) {
        if (match.index >= end) break;
        if (match.index + match[0].length > end) {
          end = match.index;
          break;
        }
      }
    }
    const before = text.charCodeAt(end - 1);
    const after = text.charCodeAt(end);
    return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff
      ? end - 1
      : end;
  }
}
