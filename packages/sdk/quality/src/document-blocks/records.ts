/** Scalar cell value permitted inside a generic hyphenated records block. */
export type DataRecordScalar = string | number | boolean | null;

/** Field value permitted inside a generic hyphenated records block. */
export type DataRecordValue = DataRecordScalar | DataRecordScalar[];

/** Flat record row parsed from a generic hyphenated JSON records block. */
export type DataRecord = Record<string, DataRecordValue>;

/** Fence language pattern for project-owned hyphenated records blocks (for example `acme-claims`). */
export const DATA_RECORDS_LANG_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/;

function isScalar(value: unknown): value is DataRecordScalar {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  );
}

function isRecordValue(value: unknown): value is DataRecordValue {
  return isScalar(value) || (Array.isArray(value) && value.every(isScalar));
}

function isFlatRecord(value: unknown): value is DataRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  return (
    entries.length > 0 && entries.every(([, fieldValue]) => isRecordValue(fieldValue))
  );
}

/** Whether a fenced block language matches the generic hyphenated records block convention (excluding retired `base-*` fences). */
export function isDataRecordsBlock(lang: string): boolean {
  return DATA_RECORDS_LANG_PATTERN.test(lang) && !lang.startsWith('base-');
}

/**
 * Parse a generic hyphenated JSON records block (`acme-claims`, etc.) into flat record rows.
 * Returns `null` when the language is not a records block or the payload is not a non-empty array of flat objects.
 */
export function readRecords(lang: string, code: string): DataRecord[] | null {
  if (!isDataRecordsBlock(lang)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(code);
  } catch {
    // tolerates: non-JSON hyphenated fences stay ordinary code blocks rather than structured record tables.
    return null;
  }
  return Array.isArray(parsed) && parsed.length > 0 && parsed.every(isFlatRecord)
    ? parsed
    : null;
}
