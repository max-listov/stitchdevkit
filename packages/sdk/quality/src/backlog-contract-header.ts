import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { BacklogFinding } from './backlog-contract-schema.ts';
import { splitReferenceValue } from './backlog-reference.ts';
import { refusedHeaderFieldReason } from './repository-layout-schema.ts';

/**
 * The form of a header, decided by the parser rather than by taste.
 *
 * Quoting, field order, a key written twice, a value carrying an unquoted colon:
 * none of these change what a document says, and all of them change what a
 * reader has to compare by eye. The rules live together because they all judge
 * the same block of text and because exactly one of them may rewrite it — a
 * reorder and a duplicate-key refusal cannot both be right about one file.
 */

/**
 * Top-level keys written more than once.
 *
 * Only the frontmatter's own indentation level counts: a key repeated inside a
 * sequence entry is the log doing its job, and `role` appears once per
 * participant on purpose.
 */
export function duplicatedKeys(frontmatter: string): string[] {
  const seen = new Map<string, number>();
  for (const line of frontmatter.split('\n')) {
    const field = /^([A-Za-z][\w-]*):/.exec(line);
    if (!field?.[1]) continue;
    seen.set(field[1], (seen.get(field[1]) ?? 0) + 1);
  }
  return [...seen].filter(([, count]) => count > 1).map(([key]) => key);
}

/**
 * The frontmatter as top-level fields, each with the lines it owns.
 *
 * A field is not a line: `participants` is a key and then a list, and any
 * rearrangement that moves lines instead of fields tears a journal apart. A
 * document whose frontmatter opens with something other than a key is returned
 * empty rather than guessed at — there is nothing to reorder safely when the
 * first block has no name.
 */
function frontmatterFields(frontmatter: string): { key: string; lines: string[] }[] {
  const fields: { key: string; lines: string[] }[] = [];
  for (const line of frontmatter.split('\n')) {
    const key = /^([A-Za-z][\w-]*):/.exec(line)?.[1];
    if (key !== undefined) {
      fields.push({ key, lines: [line] });
      continue;
    }
    const current = fields.at(-1);
    if (current === undefined) return [];
    current.lines.push(line);
  }
  return fields;
}

/**
 * The header shape, with the reference fields this repository already declared.
 *
 * A repository naming `blocked-by` as a reference field has said the field
 * exists; making it say so a second time under the header shape is the defect
 * this whole line of work removes, one settings file further in — and the two
 * lists could then disagree, which is worse than either being absent. Missing
 * ones join the references already in the order rather than trailing the end,
 * so a header stays grouped by what its fields answer.
 */
export function headerShape(
  declared: readonly string[],
  referenceFields: readonly string[],
): string[] {
  const missing = referenceFields.filter((field) => !declared.includes(field));
  if (missing.length === 0) return [...declared];
  const last = declared.reduce(
    (index, field, at) => (referenceFields.includes(field) ? at : index),
    -1,
  );
  const at = last < 0 ? declared.length : last + 1;
  return [...declared.slice(0, at), ...missing, ...declared.slice(at)];
}

/**
 * What a declared header says about the one a task actually wrote.
 *
 * Order is repaired and membership is not, and the asymmetry is the point:
 * moving a field changes nothing a reader relies on, while dropping one throws
 * away a value somebody wrote. The second is a decision, so it is reported and
 * left alone.
 */
/**
 * A quoted header scalar, and whether its quotes carry anything.
 *
 * One value acquires two spellings the moment two writers touch one corpus,
 * and both writers are correct: a converter that quotes always and a converter
 * that quotes never produce headers that read identically to every parser and
 * every gate here. So nothing refuses the pair, and the only reader who
 * notices is a person looking at two adjacent lines. Measured across a fleet:
 * eight fields written both ways inside one repository, `title` 208 quoted
 * against 504 plain, thousands of lines written by many hands over months.
 *
 * It cannot be settled by a convention either, because quoting is not a matter
 * of taste: it is required by what the value contains, and for a title or a
 * description it is required constantly. Nobody can hold that in their head
 * while typing, which is what makes it a repair rather than a rule.
 *
 * Nothing here enumerates the characters YAML treats specially. That list
 * belongs to the parser, it moves between versions, and writing it out would
 * be a second implementation of somebody else's grammar — the same defect as a
 * second name for one thing, with the failure landing silently inside other
 * people's documents. The quotes come off only when the parser, asked, reads
 * the plain form back as the identical string; every value it reads as a
 * number, a boolean, a mapping, a sequence, a comment or a padded string keeps
 * them, and so does every value this cannot decide.
 *
 * Removal only. A plain value the parser reads as something other than a
 * string is not a form question — quoting it would change what the document
 * says, and that belongs to whoever wrote it.
 */
const QUOTED_SCALAR = /^([ \t]*(?:- )?[A-Za-z][\w-]*:[ \t]+)("[^"]*"|'[^']*')[ \t]*$/;
const PipelinePositionSchema = z.object({
  pipeline: z.string().min(1),
  order: z.number().int().nonnegative(),
});
const HeaderMappingSchema = z.record(z.string(), z.unknown());

export function unquotedHeaderLine(line: string): string | null {
  const parts = QUOTED_SCALAR.exec(line);
  const prefix = parts?.[1];
  const quoted = parts?.[2];
  if (prefix === undefined || quoted === undefined) return null;
  let value: unknown;
  try {
    value = Bun.YAML.parse(quoted);
  } catch {
    // tolerates: a quoted scalar that is not valid YAML; it has no unquoted form (null), and the header check reports the line itself.
    return null;
  }
  if (typeof value !== 'string') return null;
  let plain: unknown;
  try {
    plain = Bun.YAML.parse(value);
  } catch {
    // tolerates: a value that is not valid YAML as plain text; it cannot be unquoted (null), so the quoted form stays.
    return null;
  }
  return plain === value ? `${prefix}${value}` : null;
}

export function headerFindings(input: {
  file: string;
  frontmatter: string;
  declared: readonly string[];
  referenceFields: readonly string[];
  /*
   * Whether this record can still be written. It changes nothing about what is
   * found and everything about what the reader is asked to do with it.
   */
  closedRecord?: boolean;
}): {
  findings: Omit<BacklogFinding, 'file'>[];
  /*
   * Kept apart from the rest so the caller can put them in the lane the record
   * allows. A field nobody declared is a decision while the task is open and a
   * fact about history once it is closed: the caller knows which, this does not.
   */
  undeclared: Omit<BacklogFinding, 'file'>[];
  repaired: string[] | null;
} {
  const fields = frontmatterFields(input.frontmatter);
  if (fields.length === 0) return { findings: [], undeclared: [], repaired: null };
  const findings: Omit<BacklogFinding, 'file'>[] = [];
  const undeclaredFindings: Omit<BacklogFinding, 'file'>[] = [];
  const undeclared = fields.filter((field) => !input.declared.includes(field.key));
  for (const field of undeclared) {
    undeclaredFindings.push({
      line: 1,
      token: field.key,
      reason: 'undeclared-field',
      hint: input.closedRecord
        ? `${field.key} is not one of the fields this repository declares a task carries, and this record is closed — so it is named rather than refused. Declare the field only if a record that can still be written needs it; a field that exists nowhere but in history has earned a declaration from nobody, and widening the contract to make peace with a closed record is how one fleet ended up with four different headers`
        : refusedHeaderFieldReason(field.key) !== undefined
          ? `${field.key} is refused in every task header: it ${refusedHeaderFieldReason(field.key)}. Remove the line; no declaration admits it`
          : `${field.key} is not one of the fields this repository declares a task carries. Either the header states something the repository never agreed to read, or the declaration is missing a field it uses — one rules.headerFields entry { "field", "reason" } in .passport.json; both are decisions, so nothing here removes the line`,
      repairable: false,
    });
  }
  if (undeclared.length > 0) {
    return { findings, undeclared: undeclaredFindings, repaired: null };
  }
  // A declared pipeline root explicitly carries no prerequisites; ordinary empty references are removable.
  let parsedHeader: Record<string, unknown>;
  try {
    const parsed = HeaderMappingSchema.safeParse(Bun.YAML.parse(input.frontmatter));
    if (!parsed.success)
      return { findings, undeclared: undeclaredFindings, repaired: null };
    parsedHeader = parsed.data;
  } catch {
    return { findings, undeclared: undeclaredFindings, repaired: null };
  }
  const explicitPipelineRoot = PipelinePositionSchema.safeParse(parsedHeader).success;
  const empty = fields.filter(
    (field) =>
      input.referenceFields.includes(field.key) &&
      field.lines.length === 1 &&
      !(
        explicitPipelineRoot &&
        field.key === 'depends-on' &&
        /^depends-on:\s*—\s*$/.test(field.lines[0] ?? '')
      ) &&
      splitReferenceValue(field.lines[0]?.slice(field.key.length + 1) ?? '').length === 0,
  );
  for (const field of empty) {
    findings.push({
      line: 1,
      token: field.key,
      reason: 'empty-reference-field',
      hint: `${field.key} names no reference, and the em dash is filtered out before any reader sees it — the line answers exactly what leaving it out answers`,
      repairable: true,
    });
  }
  const kept = fields.filter((field) => !empty.includes(field));
  const wanted = input.declared.filter((key) => kept.some((field) => field.key === key));
  const written = kept.map((field) => field.key);
  const ordered = written.every((key, index) => key === wanted[index]);
  if (ordered && empty.length === 0) {
    return { findings, undeclared: undeclaredFindings, repaired: null };
  }
  if (!ordered) {
    findings.push({
      line: 1,
      token: written.join(', '),
      reason: 'field-order',
      hint: `The header reads ${written.join(', ')}; this repository declares ${wanted.join(', ')}. One order everywhere is what lets a reader find the status without reading the header`,
      repairable: true,
    });
  }
  const repaired = wanted.flatMap(
    (key) => kept.find((field) => field.key === key)?.lines ?? [],
  );
  const removed = new Set(empty.map((field) => field.key));
  const expected = Object.fromEntries(
    Object.entries(parsedHeader).filter(([key]) => !removed.has(key)),
  );
  let preservesValues = false;
  try {
    preservesValues = isDeepStrictEqual(expected, Bun.YAML.parse(repaired.join('\n')));
  } catch {
    // tolerates: an order that moves an alias before its anchor; it requires a manual edit.
  }
  return {
    findings: preservesValues
      ? findings
      : findings.map((finding) => ({
          ...finding,
          repairable: false,
          hint: `${finding.hint}. Automatic repair would invalidate YAML or change another value; preserve anchor dependencies and values in a manual edit.`,
        })),
    undeclared: undeclaredFindings,
    repaired: preservesValues ? repaired : null,
  };
}

/**
 * Quote the scalars that make a frontmatter unreadable, and nothing else.
 *
 * The cause is the same one every time it has been found: a value carrying an
 * unquoted colon, which YAML reads as a nested mapping. Twenty files in this
 * project, eighteen in one peer's, three in another's and thirty-nine more
 * across a fleet sweep — every owner otherwise writes the same throwaway
 * script.
 *
 * Only a line that YAML refuses on its own is touched, and only when the value
 * carries no quote of its own: adding quotes around a value that already has
 * them is guessing at nesting, and guessing is what turns a visible breakage
 * into an invisible one. The content is unchanged — this makes the same bytes
 * readable, it does not edit them.
 *
 * Returns null when the block cannot be made readable this way, so the finding
 * stays unrepairable rather than half-applied.
 */
export function quotedFrontmatter(frontmatter: string): string | null {
  const repaired = frontmatter
    .split('\n')
    .map((line) => {
      const field = /^([A-Za-z][\w-]*): (.+)$/.exec(line);
      if (!field) return line;
      try {
        Bun.YAML.parse(line);
        return line;
      } catch {
        const value = field[2] ?? '';
        return value.includes('"') ? line : `${field[1]}: "${value}"`;
      }
    })
    .join('\n');
  if (repaired === frontmatter) return null;
  try {
    Bun.YAML.parse(repaired);
  } catch {
    // tolerates: a repair that does not parse; no repair is offered (null) and the original finding stays.
    return null;
  }
  return repaired;
}
