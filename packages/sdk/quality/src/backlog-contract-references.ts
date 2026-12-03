import { proseMask } from '../../src/markdown-fence.ts';
import { FENCE } from './backlog-contract-corpus.ts';
import type { BacklogFinding } from './backlog-contract-schema.ts';
import {
  BACKLOG_STAGES,
  type BacklogStage,
  parseBacklogReference,
  splitReferenceValue,
} from './backlog-reference.ts';

/**
 * References: a field that names another document, and a link that points at one.
 *
 * Both lanes answer the same question — does this name resolve, and is it
 * written as a name rather than as a path through a stage — and they differ only
 * in where the name sits. They travel together because the repair does: a slot
 * that can be rewritten carries its corrected line back, and a reader comparing
 * the two lanes is comparing one rule stated once.
 */

const LINK = /\[([^\]\n]*)\]\(([^)#\s]+\.md)\)/g;

const FIELD_LINE = /^([A-Za-z][\w-]*):([ \t]*)(.*?)([ \t\r]*)$/;

const SEQUENCE_ITEM = /^([ \t]*-[ \t]+)(.*?)([ \t\r]*)$/;

/** A stage-bound path as it appears in a sentence, not in a field or a link. */
/*
 * The boundary is a lookbehind, not `(?:^|/)`. Inside a global match `^`
 * anchors to the start of the whole line, so a bare `inbox/name.md` — the form
 * a writer reaches for inside backticks — was invisible while
 * `docs/backlog/inbox/name.md` was caught. A consumer found four of them after
 * this check reported their backlog green, which is the same "green in what I
 * looked at" the version line exists to expose.
 */
const STAGE_PATH = new RegExp(
  `(?<![\\w/-])(?:[\\w.-]+/)*(?:${BACKLOG_STAGES.join('|')})/[0-9]{4}-[0-9]{2}-[0-9]{2}-[^\\s\`,;)\\]]*\\.md`,
  'g',
);

/**
 * The two mechanical repairs, both applied only when the name they produce is
 * a task this backlog actually holds. Rewriting a reference to something that
 * does not exist would replace a visible breakage with an invisible one.
 *
 * Dropping a stage keeps the name. Restoring a dropped `.md` is the same kind
 * of edit and was found the same way — by running the check over a second
 * field: eighteen `depends-on` entries in this project's own backlog named
 * real tasks with the extension missing, so every tool reading them found
 * nothing and none of them said so.
 *
 * A keyed token is never repaired by extension, for the reason keyed
 * references are never resolved: the repository it names is elsewhere, and the
 * existence check that makes the repair safe cannot be run from here.
 */
function repairedToken(
  token: string,
  tasks: ReadonlyMap<string, unknown>,
): string | null {
  const parsed = parseBacklogReference(token);
  if (parsed.ok) return null;
  if (parsed.refusal.reason === 'malformed-task-name') {
    const named = `${token}.md`;
    return !token.includes(':') && tasks.has(named) ? named : null;
  }
  if (parsed.refusal.reason !== 'stage-in-reference') return null;
  const separator = token.indexOf(':');
  const key = separator === -1 ? null : token.slice(0, separator);
  const target = separator === -1 ? token : token.slice(separator + 1);
  const name = target.split('/').pop() ?? target;
  if (!tasks.has(name)) return null;
  return key === null ? name : `${key}:${name}`;
}

type LineWork = {
  readonly findings: BacklogFinding[];
  readonly line: string;
};

/**
 * One written place holding references, with enough context to put a repair
 * back in the form it was found in.
 *
 * A slot is a line rather than a field, because a YAML sequence spreads one
 * field over several lines and a repair has to land on the item's own line to
 * keep the sequence a sequence.
 */
type ReferenceSlot = {
  readonly field: string;
  /** 0-based line index in the file. */
  readonly index: number;
  /** Everything on the line before the value: `related: `, `  - `, `related: [`. */
  readonly prefix: string;
  readonly value: string;
  /** Everything after: trailing space, a carriage return, a closing bracket. */
  readonly suffix: string;
};

/**
 * Find every written place a reference-bearing field puts its values.
 *
 * Only the frontmatter is read. The field pass used to run over the whole file,
 * which made a `related:` line inside a fenced YAML example — the ordinary way
 * to document this very contract — into a finding against the document
 * explaining it, and `--write` would have rewritten the example. A field is a
 * frontmatter thing; text in the body that looks like one is prose.
 *
 * Three forms are read because all three are written and all three are valid
 * YAML: a scalar, a flow sequence, and a block sequence. Reading one of them
 * and reporting green is worse than reading none, because a green report is
 * read as "no violations" rather than as "no violations in the part I parsed".
 */
export function referenceSlots(
  lines: readonly string[],
  fields: readonly string[],
): ReferenceSlot[] {
  if (!FENCE.test(lines[0] ?? '')) return [];
  const end = lines.findIndex((line, index) => index > 0 && FENCE.test(line));
  if (end === -1) return [];
  const slots: ReferenceSlot[] = [];
  for (let index = 1; index < end; index += 1) {
    const header = FIELD_LINE.exec(lines[index] ?? '');
    if (!header) continue;
    const [, field = '', space = '', written = '', trailing = ''] = header;
    if (!fields.includes(field)) continue;
    if (written !== '') {
      const flow = /^\[(.*)\]$/.exec(written);
      slots.push(
        flow
          ? {
              field,
              index,
              prefix: `${field}:${space}[`,
              value: flow[1] ?? '',
              suffix: `]${trailing}`,
            }
          : {
              field,
              index,
              prefix: `${field}:${space}`,
              value: written,
              suffix: trailing,
            },
      );
      continue;
    }
    for (let item = index + 1; item < end; item += 1) {
      const sequence = SEQUENCE_ITEM.exec(lines[item] ?? '');
      if (!sequence) break;
      const [, dash = '', value = '', space = ''] = sequence;
      slots.push({ field, index: item, prefix: dash, value, suffix: space });
      index = item;
    }
  }
  return slots;
}

export function inspectReferenceSlot(
  slot: ReferenceSlot,
  file: string,
  tasks: ReadonlyMap<string, readonly BacklogStage[]>,
  documents: ReadonlySet<string>,
  registeredKeys: readonly string[] | undefined,
): LineWork {
  const { prefix, value, suffix } = slot;
  const line = prefix + value + suffix;
  const number = slot.index + 1;
  const findings: BacklogFinding[] = [];
  /*
   * A quoted YAML scalar is prose, and prose in a reference field is not a
   * reference list with bad punctuation — it is a note nobody can follow.
   * Splitting it would also cut it at whatever comma the sentence happens to
   * contain and report the halves as malformed names, blaming the shape of
   * something that was never meant to be a name. Found by running this checker
   * against a second backlog, which is the only place it could have been found.
   */
  if (/^["']/.test(value)) {
    return {
      findings: [
        {
          file,
          line: number,
          token: value,
          reason: 'prose-in-reference-field',
          hint: `${slot.field}: holds references; a note about them belongs in the body`,
          repairable: false,
        },
      ],
      line,
    };
  }
  const repaired: string[] = [];
  for (const token of splitReferenceValue(value)) {
    const parsed = parseBacklogReference(token);
    const repair = repairedToken(token, tasks);
    if (!parsed.ok && repair !== null) {
      findings.push({
        file,
        line: number,
        token,
        reason: parsed.refusal.reason,
        hint:
          parsed.refusal.reason === 'stage-in-reference'
            ? `A reference names a file, never a stage: write ${repair}${
                token.includes(':')
                  ? ''
                  : '. If this file lives in another repository, the stage is not the only thing wrong — write owner/repo:' +
                    repair +
                    ', because a bare name is resolved against this backlog and a repair would find the wrong task'
              }`
            : `A task is named YYYY-MM-DD-name.md; write ${repair}`,
        repairable: true,
      });
      repaired.push(repair);
      continue;
    }
    if (!parsed.ok && parsed.refusal.reason === 'not-a-reference') {
      /*
       * A phase label or a sentence about another project is a legitimate
       * inhabitant of a reference field, and reporting it would be this
       * package overruling a convention it does not own. Silence here is the
       * boundary, not an oversight.
       */
      repaired.push(token);
      continue;
    }
    if (!parsed.ok) {
      /*
       * A stage reference that cannot be repaired is dead twice over, and the
       * repair hint would name a file nobody has. Saying "write X" about a
       * task that does not exist sends the reader looking for it.
       */
      const dead = parsed.refusal.reason === 'stage-in-reference';
      findings.push({
        file,
        line: number,
        token,
        reason: dead ? 'stage-in-reference-and-dead' : parsed.refusal.reason,
        hint: dead
          ? `A reference names a file, never a stage — and no task named ${
              token.split('/').pop() ?? token
            } exists in this backlog, so dropping the stage would not save it`
          : parsed.refusal.hint,
        repairable: false,
      });
      repaired.push(token);
      continue;
    }
    /*
     * A bare name is resolved against this backlog because it claims to live
     * here. A keyed reference is not: the repository it names is somewhere
     * else, and a gate that reported it missing would be reporting the limits
     * of its own checkout as a defect in the document.
     */
    const key =
      parsed.reference.kind === 'foreign-task' || parsed.reference.kind === 'foreign-path'
        ? parsed.reference.key
        : null;
    if (key !== null && registeredKeys !== undefined && !registeredKeys.includes(key)) {
      findings.push({
        file,
        line: number,
        token,
        reason: 'unknown-repository-key',
        hint: `No repository is registered as ${key}; a reference claims an identity a registry issues, and this one issued no such key`,
        repairable: false,
      });
    }
    /*
     * Missing against every document this scan reads, not against the backlog
     * alone. `related` is offered for a research document pointing at another
     * research document, and the canon has no other field for that link — a
     * reference resolved only against tasks called such a link a task that
     * does not exist, while the file sat in a root this same scan had walked.
     */
    if (
      parsed.reference.kind === 'task' &&
      !tasks.has(parsed.reference.name) &&
      !documents.has(parsed.reference.name)
    ) {
      findings.push({
        file,
        line: number,
        token,
        reason: 'unknown-reference',
        hint: `No document named ${parsed.reference.name} exists in this backlog or the documentation roots it reads`,
        repairable: false,
      });
    }
    repaired.push(token);
  }
  /*
   * The repair goes back into the form it came from: a sequence item is one
   * line and stays one line, so the sequence stays a sequence. Rebuilding the
   * whole field as a scalar would repair a reference and reformat the document
   * around it, which is a second edit nobody asked for and the first thing a
   * reviewer would have to undo.
   */
  return {
    findings,
    line: findings.length > 0 ? prefix + repaired.join(', ') + suffix : line,
  };
}

/**
 * A markdown link to a task cannot be stable, because the path it needs is the
 * stage the task is standing in today. The repaired form is the name as a code
 * span; a label that was only restating the path collapses into it, since after
 * the rewrite that label would be prose asserting a stage.
 */
export function inspectLinks(
  line: string,
  file: string,
  number: number,
  tasks: ReadonlyMap<string, readonly BacklogStage[]>,
): LineWork {
  const findings: BacklogFinding[] = [];
  const repaired = line.replace(LINK, (whole, label: string, target: string) => {
    if (target.startsWith('http')) return whole;
    const repair = repairedToken(target, tasks);
    if (repair === null) {
      /*
       * A stage link whose target this backlog does not hold is still a stage
       * link, and reporting only the repairable ones made the check quietly
       * blind to the worst case: a link that is both stage-bound and dead.
       * Found by comparing offending places with the reference gate before any
       * copy was removed — one place it saw and this did not.
       */
      const parsed = parseBacklogReference(target);
      if (parsed.ok || parsed.refusal.reason !== 'stage-in-reference') return whole;
      findings.push({
        file,
        line: number,
        token: target,
        reason: 'stage-in-reference-and-dead',
        hint: `A reference names a file, never a stage — and no task named ${
          target.split('/').pop() ?? target
        } exists in this backlog, so dropping the stage would not save it`,
        repairable: false,
      });
      return whole;
    }
    findings.push({
      file,
      line: number,
      token: target,
      reason: 'stage-in-reference',
      hint: `A reference names a file, never a stage: write \`${repair}\``,
      repairable: true,
    });
    const plain = label.replaceAll('`', '').trim();
    const restatesPath = plain === repair || plain.endsWith(`/${repair}`);
    return restatesPath ? `\`${repair}\`` : `${label} (\`${repair}\`)`;
  });
  return { findings, line: repaired };
}

/**
 * Stage-bound paths written in prose, outside any field and outside any link.
 *
 * "Every reference names a file" was true of the frontmatter and of markdown
 * links, and untrue of the document: a consumer ran the checker to green and
 * still had eleven stage paths in their bodies, three of them already dead —
 * one broken by their own move an hour earlier. A green report that means
 * "green in the fields I read" is the failure this whole contract exists to
 * refuse, and it was mine.
 *
 * Fenced blocks are skipped, because documenting this rule requires writing a
 * bad reference and a check that reports the explanation as a violation makes
 * the documentation unwritable. That is measured rather than assumed: the
 * field pass learned it by flagging the very document that describes it.
 *
 * Never repaired. A path in a sentence carries the sentence's grammar with it,
 * and rewriting prose by machine is guessing at what the author meant.
 */
export function stagePathsInProse(
  lines: readonly string[],
  frontmatterLines: number,
): { line: number; token: string }[] {
  const found: { line: number; token: string }[] = [];
  const body = lines.slice(frontmatterLines);
  const mask = proseMask(body);
  for (let offset = 0; offset < body.length; offset += 1) {
    if (!mask[offset]) continue;
    const line = body[offset] ?? '';
    /* A markdown link is the link pass's business, not this one's. */
    const withoutLinks = line.replace(LINK, '');
    for (const match of withoutLinks.matchAll(STAGE_PATH)) {
      const token = match[0];
      found.push({ line: frontmatterLines + offset + 1, token });
    }
  }
  return found;
}
