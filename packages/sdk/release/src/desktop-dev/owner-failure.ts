import { open } from 'node:fs/promises';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';

const DEFAULT_MAX_READ_BYTES = 64 * 1024;
const OWNER_START_PATTERN = /\bowner pid \d+ starting\b/u;
const OWNER_FAILED_PATTERN = /\bowner failed\b/u;
const ERROR_HEADLINE_PATTERN =
  /\b(?:TypeError|SyntaxError|ReferenceError|RangeError|URIError|EvalError|AggregateError|DesktopDevError|Error):/u;
const GENERIC_ERROR_PREFIX_PATTERN = /^(?:error:|fatal:)/iu;
const STACK_OR_FRAME_PATTERN = /^(?:at\s+|\^|\||\d+\s*\||-{3,}|={3,})/u;

export interface OwnerFailureDiagnosis {
  readonly kind: 'owner-log' | 'pm2-err-log' | 'nothing-written';
  readonly source: string | null;
  readonly summary: string;
  readonly checkedFiles: readonly string[];
}

export interface DiagnoseOwnerFailureOptions {
  readonly ownerLogFile: string;
  readonly managerErrLogFile?: string | null;
  readonly maxReadBytes?: number;
  readonly readText?: (file: string) => Promise<string | null>;
}

function stripAnsiEscapes(input: string): string {
  const esc = String.fromCharCode(27);
  let output = '';
  let index = 0;
  while (index < input.length) {
    if (input[index] === esc && input[index + 1] === '[') {
      index += 2;
      while (index < input.length) {
        const code = input.charCodeAt(index);
        index += 1;
        if (code >= 0x40 && code <= 0x7e) break;
      }
      continue;
    }
    output += input[index];
    index += 1;
  }
  return output;
}

async function readTailTextOrNull(
  file: string,
  maxBytes: number,
): Promise<string | null> {
  return orNullWhenAbsent(async () => {
    const handle = await open(file, 'r');
    try {
      const metadata = await handle.stat();
      if (metadata.size === 0) return '';
      const length = Math.min(metadata.size, maxBytes);
      const offset = Math.max(0, metadata.size - length);
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, offset);
      return buffer.subarray(0, bytesRead).toString('utf8');
    } finally {
      await handle.close();
    }
  });
}

function normalizedLines(text: string): string[] {
  return stripAnsiEscapes(text)
    .replaceAll('\r\n', '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function extractOwnerFailedFromLog(text: string): string | null {
  const lines = normalizedLines(text);
  let lastStartIndex = -1;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (line !== undefined && OWNER_START_PATTERN.test(line)) {
      lastStartIndex = index;
      break;
    }
  }
  const searchStart = lastStartIndex >= 0 ? lastStartIndex + 1 : 0;
  for (let index = lines.length - 1; index >= searchStart; index -= 1) {
    const line = lines[index];
    if (line === undefined) continue;
    const match = OWNER_FAILED_PATTERN.exec(line);
    if (match !== null) {
      return line.slice(match.index).trim();
    }
  }
  return null;
}

function extractErrorFromManagerLog(text: string): string | null {
  const lines = normalizedLines(text);
  if (lines.length === 0) return null;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (
      line !== undefined &&
      !STACK_OR_FRAME_PATTERN.test(line) &&
      (ERROR_HEADLINE_PATTERN.test(line) || GENERIC_ERROR_PREFIX_PATTERN.test(line))
    ) {
      return line;
    }
  }
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (line !== undefined && !STACK_OR_FRAME_PATTERN.test(line)) {
      return line;
    }
  }
  return lines[lines.length - 1] ?? null;
}

/**
 * Diagnose why a non-online desktop-dev owner failed:
 * 1. Check the last `owner failed` line after the last `owner pid <N> starting` line in the owner log.
 * 2. Otherwise read the manager's actual error log path (such as PM2's `pm_err_log_path`, which
 *    carries PM2's suffixed index and captures module load errors like top-level `await` under `require()`).
 * 3. Otherwise report `nothing written` naming the checked files.
 */
export async function diagnoseOwnerFailure(
  options: DiagnoseOwnerFailureOptions,
): Promise<OwnerFailureDiagnosis> {
  const maxBytes = options.maxReadBytes ?? DEFAULT_MAX_READ_BYTES;
  const readText =
    options.readText ?? ((file: string) => readTailTextOrNull(file, maxBytes));
  const managerErrLogFile =
    options.managerErrLogFile !== undefined &&
    options.managerErrLogFile !== null &&
    options.managerErrLogFile.length > 0
      ? options.managerErrLogFile
      : null;
  const checkedFiles =
    managerErrLogFile === null
      ? [options.ownerLogFile]
      : [options.ownerLogFile, managerErrLogFile];

  const ownerText = await readText(options.ownerLogFile);
  if (ownerText !== null) {
    const ownerFailure = extractOwnerFailedFromLog(ownerText);
    if (ownerFailure !== null) {
      return {
        kind: 'owner-log',
        source: options.ownerLogFile,
        summary: ownerFailure,
        checkedFiles,
      };
    }
  }

  if (managerErrLogFile !== null) {
    const errText = await readText(managerErrLogFile);
    if (errText !== null) {
      const loadFailure = extractErrorFromManagerLog(errText);
      if (loadFailure !== null) {
        return {
          kind: 'pm2-err-log',
          source: managerErrLogFile,
          summary: `at load: ${loadFailure}`,
          checkedFiles,
        };
      }
    }
  }

  return {
    kind: 'nothing-written',
    source: null,
    summary:
      managerErrLogFile === null
        ? `nothing written (${options.ownerLogFile}; no manager error log path)`
        : `nothing written (${options.ownerLogFile}, ${managerErrLogFile})`,
    checkedFiles,
  };
}
