import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { orNullWhenAbsent } from 'stitchdevkit';

export const MAX_RELEASE_LOG_BYTES = 1_048_576;
const MAX_REDACTION_PREFIX_BYTES = 4_096;

/** A UTF-8 continuation byte: `10xxxxxx`, never the start of a character. */
function isContinuationByte(byte: number | undefined): boolean {
  return byte !== undefined && (byte & 0b1100_0000) === 0b1000_0000;
}

/**
 * Keep the last `maxBytes` and stay under them after the round trip.
 *
 * Cutting a UTF-8 buffer at a byte offset can land inside a character, and
 * decoding the remainder turns that fragment into U+FFFD — which encodes to
 * three bytes where one or two were cut. The result is a string *longer* than
 * the bound it was cut to. That is not theory: a gates log full of `✓`, `→` and
 * `━` was capped at exactly one mebibyte, written back at 1_048_578 bytes, and
 * the reader's bounded-file contract refused it — after the release had already
 * created its tag. So the partial sequence is dropped rather than replaced, and
 * the returned text always re-encodes to at most `maxBytes`.
 */
export function boundedTextTail(value: string, maxBytes: number): string {
  const bytes = Buffer.from(value);
  if (bytes.length <= maxBytes) return value;
  let start = bytes.length - maxBytes;
  while (start < bytes.length && isContinuationByte(bytes[start])) start += 1;
  return bytes.subarray(start).toString();
}

/** The head counterpart, with the same guarantee and the same reason. */
function boundedTextHead(value: string, maxBytes: number): string {
  const bytes = Buffer.from(value);
  if (bytes.length <= maxBytes) return value;
  let end = maxBytes;
  while (end > 0 && isContinuationByte(bytes[end])) end -= 1;
  return bytes.subarray(0, end).toString();
}

/**
 * Both channels of one command in at most `maxBytes`, standard output first.
 *
 * A channel that fits in half the bound is kept whole and the other takes what is left; two that
 * do not fit keep half each. Cutting the joined text instead kept only the channel written last:
 * the test runner reports on standard error, a megabyte of it and more in a whole gate run, so the
 * kept log of the gates held no line of their standard output, and the table of gate stages, the
 * selection and the snapshot verdict of a release were not in its evidence.
 */
export function combinedOutputTail(
  stdout: string,
  stderr: string,
  maxBytes: number,
): string {
  const outBytes = Buffer.byteLength(stdout);
  const errBytes = Buffer.byteLength(stderr);
  if (outBytes + errBytes <= maxBytes) return `${stdout}${stderr}`;
  const half = Math.floor(maxBytes / 2);
  const outShare = outBytes <= half ? outBytes : Math.max(half, maxBytes - errBytes);
  return `${boundedTextTail(stdout, outShare)}${boundedTextTail(stderr, maxBytes - outShare)}`;
}

export function redactReleaseLog(value: string): string {
  return value
    .replace(
      /-----BEGIN [^-]+ PRIVATE KEY-----[\s\S]*?-----END [^-]+ PRIVATE KEY-----/g,
      '[redacted-private-key]',
    )
    .replace(/^[\s\S]*?-----END [^-]+ PRIVATE KEY-----/g, '[redacted-private-key]')
    .replace(/-----BEGIN [^-]+ PRIVATE KEY-----[\s\S]*$/g, '[redacted-private-key]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:)[^\s@/]+@/gi, '$1[redacted]@')
    .replace(/\bauthorization\s*[:=][^\r\n]*/gi, 'authorization=[redacted]')
    .replace(
      /\b[A-Z0-9_]*(?:TOKEN|PASSWORD|SECRET|API_KEY|AUTHORIZATION|PRIVATE_KEY|CREDENTIAL)[A-Z0-9_]*\s*=\s*(?:(["'])[\s\S]*?\1|[^\s]+)/g,
      (match) => `${match.slice(0, match.indexOf('=') + 1)}[redacted]`,
    )
    .replace(
      /\b(token|password|secret|api[_-]?key|authorization)\s*[:=]\s*[^\s]+/gi,
      '$1=[redacted]',
    );
}

/**
 * The last `maxBytes` of one output channel with secrets removed line by line. Bytes arrive
 * through `write` as the command produces them; `finish` closes the last line and returns
 * the redacted tail.
 */
export function createRedactedTail(maxBytes = MAX_RELEASE_LOG_BYTES): {
  write(bytes: Uint8Array): void;
  finish(): string;
} {
  const decoder = new TextDecoder();
  let output = '';
  let prefix = '';
  let tail = '';
  let privateKey = false;
  let quotedSecret: '"' | "'" | null = null;

  /* Cut once per `maxBytes` written, not once per line: a cut copies the whole kept tail. */
  let uncutBytes = 0;
  const appendOutput = (value: string) => {
    output += value;
    uncutBytes += Buffer.byteLength(value);
    if (uncutBytes <= maxBytes) return;
    output = boundedTextTail(output, maxBytes);
    uncutBytes = 0;
  };
  const resetLine = () => {
    prefix = '';
    tail = '';
  };
  const appendFragment = (value: string) => {
    if (Buffer.byteLength(prefix) < MAX_REDACTION_PREFIX_BYTES) {
      prefix = boundedTextHead(prefix + value, MAX_REDACTION_PREFIX_BYTES);
    }
    tail = boundedTextTail(tail + value, maxBytes);
  };
  const flushLine = (newline: string) => {
    const sensitiveAssignment =
      /\bauthorization\s*[:=]/i.test(prefix) ||
      /\b[A-Z0-9_]*(?:TOKEN|PASSWORD|SECRET|API_KEY|AUTHORIZATION|PRIVATE_KEY|CREDENTIAL)[A-Z0-9_]*\s*=/.test(
        prefix,
      ) ||
      /\b(token|password|secret|api[_-]?key|authorization)\s*[:=]/i.test(prefix);
    const beginsPrivateKey = /-----BEGIN [^-]+ PRIVATE KEY-----/.test(prefix);
    const endsPrivateKey = /-----END [^-]+ PRIVATE KEY-----/.test(tail);
    const continuingSecret = quotedSecret !== null;
    const sensitive =
      privateKey || beginsPrivateKey || continuingSecret || sensitiveAssignment;

    if (sensitiveAssignment && quotedSecret === null) {
      const assignment = /[:=]\s*(["'])/.exec(prefix);
      const quote = assignment?.[1];
      if (assignment && (quote === '"' || quote === "'")) {
        const afterOpening = prefix.slice(assignment.index + assignment[0].length);
        if (!afterOpening.includes(quote) && !tail.endsWith(quote)) quotedSecret = quote;
      }
    } else if (quotedSecret && tail.includes(quotedSecret)) {
      quotedSecret = null;
    }
    if (beginsPrivateKey) privateKey = true;
    if (endsPrivateKey) privateKey = false;
    appendOutput(sensitive ? `[redacted]${newline}` : redactReleaseLog(tail) + newline);
    resetLine();
  };

  return {
    write(bytes) {
      const decoded = decoder.decode(bytes, { stream: true });
      let offset = 0;
      for (const match of decoded.matchAll(/\r?\n/g)) {
        const index = match.index;
        appendFragment(decoded.slice(offset, index));
        flushLine(match[0]);
        offset = index + match[0].length;
      }
      appendFragment(decoded.slice(offset));
    },
    finish() {
      appendFragment(decoder.decode());
      if (prefix || tail) flushLine('');
      return boundedTextTail(output, maxBytes);
    },
  };
}

export async function readRootOwnedFile(
  file: string,
  maxBytes = MAX_RELEASE_LOG_BYTES,
  expectedUid = 0,
): Promise<string> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const metadata = await handle.stat();
    if (
      !metadata.isFile() ||
      metadata.uid !== expectedUid ||
      metadata.nlink !== 1 ||
      (metadata.mode & 0o022) !== 0 ||
      metadata.size < 1 ||
      metadata.size > maxBytes
    ) {
      throw new Error(`Root-owned bounded file contract failed: ${file}`);
    }
    return await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
}

/**
 * The bytes of a root-owned file, or `null` when nothing is there. Absence is the only
 * answer read as "no file": a file that exists but is not root-owned, is a link, is empty
 * or cannot be read refuses with its cause, because the caller decides from it whether a
 * transaction already finished.
 */
export function readRootOwnedFileIfPresent(
  file: string,
  maxBytes = MAX_RELEASE_LOG_BYTES,
  expectedUid = 0,
): Promise<string | null> {
  return orNullWhenAbsent(() => readRootOwnedFile(file, maxBytes, expectedUid));
}

export async function boundedRegularFileSize(
  file: string,
  maxBytes: number,
): Promise<number> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const metadata = await handle.stat();
    if (
      !metadata.isFile() ||
      metadata.nlink !== 1 ||
      metadata.size < 1 ||
      metadata.size > maxBytes
    ) {
      throw new Error(`Bounded regular file contract failed: ${file}`);
    }
    return metadata.size;
  } finally {
    await handle.close();
  }
}

/** The last `maxBytes` of one output channel; bytes arrive through `write`, `finish` returns the text. */
export function createBoundedTail(maxBytes = MAX_RELEASE_LOG_BYTES): {
  write(bytes: Uint8Array): void;
  finish(): string;
} {
  let tail = Buffer.alloc(0);
  return {
    write(bytes) {
      tail = Buffer.concat([tail, Buffer.from(bytes)]).subarray(-maxBytes);
    },
    finish() {
      return tail.toString('utf8');
    },
  };
}
