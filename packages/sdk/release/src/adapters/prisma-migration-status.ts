export const PRISMA_MIGRATION_ID_PATTERN = '^[0-9]{14}_[A-Za-z0-9_-]+$';
export const PRISMA_MIGRATION_ID_RE = /^[0-9]{14}_[A-Za-z0-9_-]+$/;

const PRISMA_PENDING_HEADER_RE = /Following migrations? have not yet been applied:/i;
const PRISMA_DIVERGED_BANNER_RE =
  /^Your\s+local\s+migration\s+history\s+and\s+the\s+migrations\s+table\s+from\s+your\s+database\s+are\s+different:$/i;
const PRISMA_LAST_COMMON_RE = /^The\s+last\s+common\s+migration\s+is:\s*(.*)$/i;
const PRISMA_DIVERGED_PENDING_HEADER_RE =
  /^The\s+migrations?\s+(?:have|has)\s+not\s+yet\s+been\s+applied:$/i;
const PRISMA_DIVERGED_UNPERSISTED_HEADER_RE =
  /^The\s+migrations?\s+from\s+the\s+database\s+(?:are|is)\s+not\s+found\s+locally\s+in\s+.+:$/i;
const PRISMA_DIVERGED_MARKER_RE =
  /(?:\bdiverged\b|local\s+migration\s+history\s+and\s+the\s+migrations\s+table.*different|the\s+last\s+common\s+migration\s+is:|not\s+(?:found|applied)\s+locally)/i;

const PRISMA_NON_DIVERGED_UNHEALTHY_PATTERNS: ReadonlyArray<{
  readonly kind: string;
  readonly pattern: RegExp;
}> = [
  {
    kind: 'failed migrations',
    pattern:
      /(?:following\s+migrations?\s+have\s+failed|migration(?:\(s\)|s)?\s+(?:have\s+)?failed|found\s+failed\s+migrations|\bP3009\b)/i,
  },
  {
    kind: 'modified applied migrations',
    pattern: /modified\s+after\s+they\s+were\s+applied/i,
  },
  {
    kind: 'missing local migrations',
    pattern: /missing\s+from\s+the\s+local\s+migrations\s+directory/i,
  },
  {
    kind: 'schema drift',
    pattern: /\b(?:drift\s+detected|schema\s+drift)\b/i,
  },
  {
    kind: 'Prisma error',
    pattern: /(?:^Error:|\bP3\d{3}\b)/i,
  },
];

function isValidLastCommonLine(trimmed: string): boolean {
  const match = PRISMA_LAST_COMMON_RE.exec(trimmed);
  if (match === null) return false;
  return PRISMA_MIGRATION_ID_RE.test((match[1] ?? '').trim());
}

function findMatchingLineIndices(lines: readonly string[], pattern: RegExp): number[] {
  const indices: number[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = (lines[index] ?? '').trim();
    if (pattern.test(trimmed)) indices.push(index);
  }
  return indices;
}

function readContiguousMigrationBlock(
  lines: readonly string[],
  headerIndex: number,
): { readonly migrations: string[]; readonly lineIndices: Set<number> } {
  const migrations: string[] = [];
  const lineIndices = new Set<number>();
  for (let index = headerIndex + 1; index < lines.length; index += 1) {
    const trimmed = (lines[index] ?? '').trim();
    if (!PRISMA_MIGRATION_ID_RE.test(trimmed)) break;
    migrations.push(trimmed);
    lineIndices.add(index);
  }
  return { migrations, lineIndices };
}

function assertNoNonDivergedUnhealthyLines(
  lines: readonly string[],
  details: string,
): void {
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (
      trimmed === '' ||
      PRISMA_MIGRATION_ID_RE.test(trimmed) ||
      isValidLastCommonLine(trimmed)
    ) {
      continue;
    }
    const unhealthy = PRISMA_NON_DIVERGED_UNHEALTHY_PATTERNS.find(({ pattern }) =>
      pattern.test(trimmed),
    );
    if (unhealthy !== undefined) {
      throw new Error(
        `Prisma migration status reported ${unhealthy.kind}; refusing to treat output as pending migrations:\n${details}`,
      );
    }
  }
}

function parseDivergedPrismaPendingMigrations(
  lines: readonly string[],
  details: string,
  squashedMigrations: readonly string[],
): string[] {
  if (findMatchingLineIndices(lines, PRISMA_PENDING_HEADER_RE).length > 0) {
    throw new Error(
      `Prisma migration status reported diverged migration history; refusing to treat output as pending migrations:\n${details}`,
    );
  }

  const bannerIndices = findMatchingLineIndices(lines, PRISMA_DIVERGED_BANNER_RE);
  const lastCommonIndices = findMatchingLineIndices(lines, PRISMA_LAST_COMMON_RE);
  const pendingHeaderIndices = findMatchingLineIndices(
    lines,
    PRISMA_DIVERGED_PENDING_HEADER_RE,
  );
  const unpersistedHeaderIndices = findMatchingLineIndices(
    lines,
    PRISMA_DIVERGED_UNPERSISTED_HEADER_RE,
  );

  const bannerIndex = bannerIndices[0];
  const lastCommonIndex = lastCommonIndices[0];
  const pendingHeaderIndex = pendingHeaderIndices[0];
  const unpersistedHeaderIndex = unpersistedHeaderIndices[0];

  if (
    bannerIndex === undefined ||
    bannerIndices.length !== 1 ||
    lastCommonIndex === undefined ||
    lastCommonIndices.length !== 1 ||
    pendingHeaderIndex === undefined ||
    pendingHeaderIndices.length !== 1 ||
    unpersistedHeaderIndex === undefined ||
    unpersistedHeaderIndices.length !== 1 ||
    bannerIndex >= lastCommonIndex ||
    lastCommonIndex >= pendingHeaderIndex ||
    lastCommonIndex >= unpersistedHeaderIndex
  ) {
    throw new Error(
      `Prisma migration status reported diverged migration history; refusing to treat output as pending migrations:\n${details}`,
    );
  }

  const lastCommonMatch = PRISMA_LAST_COMMON_RE.exec(
    (lines[lastCommonIndex] ?? '').trim(),
  );
  const lastCommon = (lastCommonMatch?.[1] ?? '').trim();
  if (!PRISMA_MIGRATION_ID_RE.test(lastCommon)) {
    throw new Error(
      `Prisma migration status reported diverged migration history without a valid common migration (${lastCommon || 'empty'}); refusing to apply squashedMigrations:\n${details}`,
    );
  }

  const recognizedDivergedLineIndices = new Set<number>([
    bannerIndex,
    lastCommonIndex,
    unpersistedHeaderIndex,
  ]);
  for (let index = 0; index < lines.length; index += 1) {
    if (recognizedDivergedLineIndices.has(index)) continue;
    const trimmed = (lines[index] ?? '').trim();
    if (trimmed === '' || PRISMA_MIGRATION_ID_RE.test(trimmed)) continue;
    if (PRISMA_DIVERGED_MARKER_RE.test(trimmed)) {
      throw new Error(
        `Prisma migration status reported diverged migration history; refusing to treat output as pending migrations:\n${details}`,
      );
    }
  }

  const pendingBlock = readContiguousMigrationBlock(lines, pendingHeaderIndex);
  const unpersistedBlock = readContiguousMigrationBlock(lines, unpersistedHeaderIndex);

  if (pendingBlock.migrations.length === 0) {
    throw new Error(
      `Cannot determine pending Prisma migrations from diverged status output:\n${details}`,
    );
  }
  if (unpersistedBlock.migrations.length === 0) {
    throw new Error(
      `Cannot determine database-only Prisma migrations from diverged status output:\n${details}`,
    );
  }

  const pendingSet = new Set(pendingBlock.migrations);
  if (pendingSet.size !== pendingBlock.migrations.length) {
    throw new Error(
      `Prisma migration status reported duplicate pending migrations:\n${details}`,
    );
  }
  const unpersistedSet = new Set(unpersistedBlock.migrations);
  if (unpersistedSet.size !== unpersistedBlock.migrations.length) {
    throw new Error(
      `Prisma migration status reported duplicate database-only migrations:\n${details}`,
    );
  }

  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = (lines[index] ?? '').trim();
    if (!PRISMA_MIGRATION_ID_RE.test(trimmed)) continue;
    if (
      !pendingBlock.lineIndices.has(index) &&
      !unpersistedBlock.lineIndices.has(index)
    ) {
      throw new Error(
        `Prisma migration status reported unexpected migration entries outside diverged status blocks:\n${details}`,
      );
    }
  }

  if (
    pendingSet.has(lastCommon) ||
    unpersistedSet.has(lastCommon) ||
    pendingBlock.migrations.some((migration) => unpersistedSet.has(migration))
  ) {
    throw new Error(
      `Prisma migration status reported overlapping migration entries in diverged history:\n${details}`,
    );
  }

  const declaredSet = new Set(squashedMigrations);
  const extraInDatabase = unpersistedBlock.migrations
    .filter((migration) => !declaredSet.has(migration))
    .sort();
  const missingFromDatabase = squashedMigrations
    .filter((migration) => !unpersistedSet.has(migration))
    .sort();
  if (extraInDatabase.length > 0 || missingFromDatabase.length > 0) {
    const reasons: string[] = [];
    if (extraInDatabase.length > 0) {
      reasons.push(`unexpected in database: ${extraInDatabase.join(', ')}`);
    }
    if (missingFromDatabase.length > 0) {
      reasons.push(`missing from database history: ${missingFromDatabase.join(', ')}`);
    }
    throw new Error(
      `Prisma migration status reported diverged migration history that does not match declared squashedMigrations (${reasons.join('; ')}):\n${details}`,
    );
  }

  return pendingBlock.migrations;
}

/**
 * Extracts pending migration names strictly from Prisma's unapplied-migrations block.
 *
 * Any failed, modified, missing, drifted, or unexpected error output fails closed even when
 * timestamped migration IDs also appear in the output. Diverged history is refused unless
 * `squashedMigrations` is declared and the database-only section matches that set exactly.
 */
export function parsePrismaPendingMigrations(
  details: string,
  squashedMigrations?: readonly string[],
): string[] {
  const lines = details.split(/\r?\n/);
  assertNoNonDivergedUnhealthyLines(lines, details);

  const hasDivergedMarker = lines.some((rawLine) => {
    const trimmed = rawLine.trim();
    if (trimmed === '' || PRISMA_MIGRATION_ID_RE.test(trimmed)) return false;
    return PRISMA_DIVERGED_MARKER_RE.test(trimmed);
  });

  if (hasDivergedMarker) {
    if (squashedMigrations === undefined || squashedMigrations.length === 0) {
      throw new Error(
        `Prisma migration status reported diverged migration history; refusing to treat output as pending migrations:\n${details}`,
      );
    }
    return parseDivergedPrismaPendingMigrations(lines, details, squashedMigrations);
  }

  const headerIndices = findMatchingLineIndices(lines, PRISMA_PENDING_HEADER_RE);
  const [headerIndex, extraHeaderIndex] = headerIndices;
  if (headerIndex === undefined || extraHeaderIndex !== undefined) {
    throw new Error(
      `Cannot determine pending Prisma migrations from status output:\n${details}`,
    );
  }

  const pending = readContiguousMigrationBlock(lines, headerIndex).migrations;
  if (pending.length === 0) {
    throw new Error(
      `Cannot determine pending Prisma migrations from status output:\n${details}`,
    );
  }
  if (new Set(pending).size !== pending.length) {
    throw new Error(
      `Prisma migration status reported duplicate pending migrations:\n${details}`,
    );
  }
  return pending;
}
