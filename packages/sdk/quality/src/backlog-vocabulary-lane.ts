import path from 'node:path';
import { readTextOrNull } from '../../src/fs-presence.ts';
import type {
  BacklogContractSettings,
  BacklogFinding,
} from './backlog-contract-schema.ts';
import {
  owningVocabulary,
  passportDeclaringVocabulary,
  undeclaredVocabularyHint,
  vocabulariesOfCorpus,
} from './document-vocabulary-declaration.ts';
import { PASSPORT_FILE } from './passport-schema.ts';

/**
 * Whether this repository's rules read task bodies at all.
 *
 * A body is read for its form (`taskBodySince`), its evidence (`taskEvidenceSince`) and for
 * whether an `implemented` row is backed by work (`implementedRoleSince`). A repository that
 * declared none of them never reads a body, so the language it is written in is not asked.
 */
export function readsTaskBodies(settings: BacklogContractSettings): boolean {
  return (
    settings.taskBodySince !== undefined ||
    settings.taskEvidenceSince !== undefined ||
    settings.implementedRoleSince !== undefined
  );
}

/**
 * The one refusal of a backlog whose rules read bodies and whose passport declares no
 * vocabulary, with the passport repair when a single ready vocabulary owns every label.
 */
export async function inspectUndeclaredVocabulary(input: {
  root: string;
  settings: BacklogContractSettings;
  taskTexts: ReadonlyMap<string, string>;
}): Promise<{
  finding: BacklogFinding | null;
  repair: { file: string; original: string; contents: string } | null;
}> {
  const { settings } = input;
  if (
    settings.vocabulary !== undefined ||
    !readsTaskBodies(settings) ||
    input.taskTexts.size === 0
  )
    return { finding: null, repair: null };
  const corpus = vocabulariesOfCorpus(input.taskTexts.values());
  const only = owningVocabulary(corpus);
  const original = await readTextOrNull(path.join(input.root, PASSPORT_FILE));
  const contents =
    only !== null && original !== null
      ? passportDeclaringVocabulary(original, only)
      : null;
  return {
    finding: {
      file: PASSPORT_FILE,
      line: 1,
      token: 'rules.vocabulary',
      reason: 'vocabulary-undeclared',
      hint: undeclaredVocabularyHint(corpus, PASSPORT_FILE),
      repairable: contents !== null,
    },
    repair:
      contents === null || original === null
        ? null
        : { file: PASSPORT_FILE, original, contents },
  };
}
