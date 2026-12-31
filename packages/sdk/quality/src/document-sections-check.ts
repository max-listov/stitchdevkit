import { resolveBacklogContractSettings } from './backlog-contract-settings.ts';
import { backlogFileLocation } from './backlog-file-location.ts';
import { readMarkdownTargets } from './document-media-files.ts';
import { declaredVocabulary } from './document-vocabulary.ts';
import { readPassportForCatalog } from './passport.ts';
import { resolveBacklogRoots } from './repository-layout.ts';
import { inspectRequiredSections } from './task-sections.ts';

export interface DocumentSectionFinding {
  readonly file: string;
  readonly line: number;
  readonly section: string;
  readonly message: string;
}

/** The live tasks among the documents asked for that lack a section their repository requires. */
export async function inspectDocumentSections(input: {
  readonly root: string;
  readonly targets?: readonly string[];
  readonly documentationRoots?: readonly string[];
}): Promise<DocumentSectionFinding[]> {
  const passport = await readPassportForCatalog(input.root);
  const required = passport?.rules?.requiredSections;
  const vocabulary = declaredVocabulary(passport?.rules?.vocabulary);
  if (passport === null || required === undefined || vocabulary === null) return [];
  const settings = await resolveBacklogContractSettings(
    { root: input.root },
    readPassportForCatalog,
  );
  const { roots } = await resolveBacklogRoots(input.root, settings.backlogRoots);
  const documents = await readMarkdownTargets(input);
  return documents.flatMap(({ file, content }) => {
    const location = backlogFileLocation(file, roots);
    if (location.kind !== 'task') return [];
    return inspectRequiredSections(file, content, {
      required,
      vocabulary,
      stage: location.stage,
    }).map(({ line, token, hint }) => ({ file, line, section: token, message: hint }));
  });
}

export const formatDocumentSectionFinding = (finding: DocumentSectionFinding): string =>
  `${finding.file}:${finding.line} ${finding.section} — ${finding.message}`;
