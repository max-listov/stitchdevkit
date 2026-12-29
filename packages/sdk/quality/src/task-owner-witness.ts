import type { BacklogFinding } from './backlog-contract-schema.ts';
import type { DocumentVocabulary } from './document-vocabulary.ts';
import { readTaskCard } from './task-card.ts';
import { namedTaskItems } from './task-text.ts';

/*
 * «The owner has seen it» is no acceptance: nobody but the owner can close it, the owner was not asked, and
 * tasks whose checks were green stood open for a look nobody needed. Whoever does the task proves it. The owner is
 * waited for only for what nobody else can do, and then the item names that act.
 */

/** How far a verb may stand from its subject: «ML finally tried it on the phone». */
const VERB_WITHIN = 3;

/** An article may stand before the owner. */
const OPENING_WORDS = 2;

const wordsOf = (text: string): string[] =>
  text
    .normalize('NFC')
    /* What is quoted is a name or somebody's words, and no claim of the item. */
    .replaceAll(/«[^»]*»|"[^"]*"|`[^`]*`/g, ' ')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word !== '');

/** `увид*` is every word that begins so; without the star it is the word itself. */
const matches = (word: string | undefined, spelling: string): boolean =>
  word !== undefined &&
  (spelling.endsWith('*') ? word.startsWith(spelling.slice(0, -1)) : word === spelling);

interface OwnerWords {
  /** How the owner is called: the words of the vocabulary and the names of the owner file. */
  readonly names: readonly string[];
  /** Seeing, trying and being pleased. */
  readonly verbs: readonly string[];
  /** The same in forms that in an item tell what the product does. */
  readonly waited: readonly string[];
}

function ownerWordsOf(
  vocabulary: DocumentVocabulary,
  names: readonly string[],
): OwnerWords {
  const { who, verbs, waited } = vocabulary.ownerWitness;
  return { names: [...who, ...names.map((name) => name.toLowerCase())], verbs, waited };
}

/**
 * Whether a text makes the owner a witness. An item says it in its first words, and further on it may tell of the
 * owner for another reason. `after-owner`: the text goes on from a word that already names the owner.
 */
function namesOwnerAsWitness(
  text: string,
  words: OwnerWords,
  where: 'start' | 'anywhere' | 'after-owner',
): boolean {
  const said = wordsOf(text);
  const verbs = where === 'start' ? words.verbs : [...words.verbs, ...words.waited];
  const verbNear = (from: number): boolean =>
    said
      .slice(from, from + VERB_WITHIN)
      .some((word) => verbs.some((verb) => matches(word, verb)));
  if (where === 'after-owner' && verbNear(0)) return true;
  return said.some(
    (word, index) =>
      (where !== 'start' || index < OPENING_WORDS) &&
      words.names.some((name) => matches(word, name)) &&
      verbNear(index + 1),
  );
}

/** The open acceptance items and the waits of a task that wait for the owner to look. */
export function inspectOwnerWitness(
  file: string,
  text: string,
  vocabulary: DocumentVocabulary,
  names: readonly string[],
): BacklogFinding[] {
  const words = ownerWordsOf(vocabulary, names);
  if (words.names.length === 0 || words.verbs.length === 0) return [];
  const finding = (line: number, token: string): BacklogFinding => ({
    file,
    line,
    token,
    reason: 'owner-as-witness',
    hint: 'whoever does the task proves it: write what is checked and by what (a run, a device, a picture). Wait for the owner only for what nobody else can do, and name that act',
    repairable: false,
  });
  const items = namedTaskItems(text, vocabulary)
    .filter(
      ({ id, state, text: said }) =>
        id.startsWith('a') &&
        state === 'open' &&
        namesOwnerAsWitness(said, words, 'start'),
    )
    .map(({ id, line, text: said }) => finding(line, `${id} ${said}`));
  const waits = readTaskCard({ file, text, vocabulary })
    .waitingOn.filter(({ who, what }) =>
      who === 'owner'
        ? namesOwnerAsWitness(what, words, 'after-owner')
        : namesOwnerAsWitness(what, words, 'anywhere'),
    )
    .map(({ what }) =>
      finding(
        Math.max(1, text.split('\n').findIndex((line) => line.includes(what)) + 1),
        what,
      ),
    );
  return [...items, ...waits];
}
