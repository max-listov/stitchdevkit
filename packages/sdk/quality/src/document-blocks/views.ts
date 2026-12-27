import {
  DOCUMENT_BLOCK_SAMPLES,
  type DocumentBlockSample,
  SAMPLED_BLOCKS,
  sampleCode,
} from './sample.ts';

/** What one place of a program that shows documents says of the blocks. */
export interface DocumentViewDeclaration {
  /** The blocks it draws. */
  readonly draws: readonly string[];
  /** The blocks it does not draw, each with its reason. It shows a card with the name of the block. */
  readonly leaves?: Readonly<Record<string, string>> | undefined;
}

/** One thing wrong with a view. */
export interface DocumentViewFinding {
  readonly block: string;
  readonly message: string;
}

/**
 * Whether a view answers for every block of this package, for `records` and for the blocks its repository
 * defines itself. A block it says nothing of is a finding, so a new block is seen by everyone who shows documents.
 */
export function documentViewAnswers(
  view: DocumentViewDeclaration,
  ownBlocks: readonly string[] = [],
): DocumentViewFinding[] {
  const known = [...SAMPLED_BLOCKS, ...ownBlocks];
  const left = Object.keys(view.leaves ?? {});
  const findings: DocumentViewFinding[] = [];
  for (const block of known) {
    const [draws, leaves] = [view.draws.includes(block), left.includes(block)];
    if (!draws && !leaves)
      findings.push({
        block,
        message:
          'it does not say whether it draws this block: name it in draws or in leaves',
      });
    if (draws && leaves)
      findings.push({ block, message: 'it is both in draws and in leaves' });
  }
  for (const block of new Set([...view.draws, ...left]))
    if (!known.includes(block))
      findings.push({ block, message: 'there is no such block' });
  return findings;
}

const squeezed = (text: string) => text.replace(/\s+/gu, '');

/** The beginning of the code of a block: enough to belong to this block alone. */
const CODE_BEGINNING = 48;

function shownWrong(
  sample: DocumentBlockSample,
  draws: boolean,
  text: string,
): string | null {
  if (text.includes(squeezed(sampleCode(sample)).slice(0, CODE_BEGINNING)))
    return draws
      ? 'it shows the code of the block, not the block'
      : 'it shows the code of the block: show a card with its name, and the code when it is opened';
  if (!draws)
    return text.includes(squeezed(sample.lang))
      ? null
      : `it shows no card with the name ${sample.lang}`;
  const absent = sample.words.filter((word) => !text.includes(squeezed(word)));
  if (absent.length === 0) return null;
  return `it does not show ${absent.map((word) => `«${word}»`).join(', ')}`;
}

/**
 * Whether a view shows the sample document (`documentBlockSample`) as it says. `text` is what a person can read
 * in it before they open anything: words, not markup. Spaces and line ends do not count.
 */
export function judgeDocumentView(
  view: DocumentViewDeclaration,
  text: string,
): DocumentViewFinding[] {
  const shown = squeezed(text);
  return DOCUMENT_BLOCK_SAMPLES.flatMap((sample) => {
    const draws = view.draws.includes(sample.block);
    if (!draws && !Object.hasOwn(view.leaves ?? {}, sample.block)) return [];
    const message = shownWrong(sample, draws, shown);
    return message === null ? [] : [{ block: sample.block, message }];
  });
}
