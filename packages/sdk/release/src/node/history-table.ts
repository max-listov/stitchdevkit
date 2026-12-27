import type { Actor } from '../../../src/actor.ts';

/** Lines whose cells stand under each other; the first row names the columns. */
export function rows(cells: readonly (readonly string[])[]): string[] {
  const widths = (cells[0] ?? []).map((_, column) =>
    Math.max(...cells.map((row) => (row[column] ?? '').length)),
  );
  return cells.map((row) =>
    row
      .map((cell, column) => cell.padEnd(widths[column] ?? 0))
      .join('  ')
      .trimEnd(),
  );
}

/** An instant to the minute, in the zone it is kept in. */
export const minuteOf = (instant: string): string =>
  `${instant.slice(0, 16).replace('T', ' ')}Z`;

/** Who did it, by the shortest name that tells one from another. */
export function actorName(actor: Actor | null | undefined): string {
  switch (actor?.kind) {
    case 'agent':
      return actor.address ?? actor.title ?? actor.harness;
    case 'human':
      return actor.name;
    case 'ci':
      return actor.workflow ?? actor.provider;
    default:
      return actor?.kind ?? '-';
  }
}
