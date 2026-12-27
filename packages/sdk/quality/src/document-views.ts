import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  ambientEnvironmentWithoutInspector,
  commandText,
  runFiniteCommand,
} from '../../src/command.ts';
import { withRunScratch } from '../../src/run-scratch.ts';
import { documentBlockSample } from './document-blocks/sample.ts';
import {
  type DocumentViewFinding,
  documentViewAnswers,
  judgeDocumentView,
} from './document-blocks/views.ts';
import { declaredDocumentBlocks } from './document-blocks-declared.ts';
import type { Passport } from './passport-schema.ts';

type DeclaredViews = NonNullable<
  NonNullable<NonNullable<Passport['rules']>['documentBlocks']>['views']
>;
type DeclaredView = DeclaredViews[string];

/** A program that shows one short document. A first build of a native window takes most of it. */
const SHOW_TIMEOUT_MS = 180_000;
const SHOWN_BYTES = 4 * 1024 * 1024;

/** What one view turned out to be. */
export interface DocumentViewReport {
  readonly view: string;
  readonly findings: readonly DocumentViewFinding[];
  /** Why the sample was not shown here; `null` when it was. */
  readonly notShown: string | null;
}

async function shownText(root: string, view: DeclaredView, sample: string) {
  const outcome = await runFiniteCommand({
    argv: [...view.prints, sample],
    cwd: root,
    environment: ambientEnvironmentWithoutInspector(),
    stdin: new Uint8Array(),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: SHOWN_BYTES } },
    timeoutMs: SHOW_TIMEOUT_MS,
  });
  if (outcome.exitCode === 0)
    return { text: commandText(outcome, 'stdout', { trim: true, invalid: 'replace' }) };
  const said = commandText(outcome, 'stderr', { trim: true, invalid: 'replace' });
  return {
    failed: `\`${view.prints.join(' ')}\` ended with ${outcome.exitCode ?? outcome.signal}: ${said.split('\n').at(-1) ?? ''}`,
  };
}

/** Judge the views a passport declares: first what each one says, then what it shows of the sample document. */
export async function inspectDocumentViews(input: {
  readonly root: string;
  readonly passport: Passport | null;
  /** Only these views; all of them without it. */
  readonly names?: readonly string[];
  readonly platform?: NodeJS.Platform;
}): Promise<DocumentViewReport[]> {
  const views = input.passport?.rules?.documentBlocks?.views ?? {};
  const names = input.names?.length ? input.names : Object.keys(views);
  const own = Object.keys(await declaredDocumentBlocks(input.root, input.passport));
  const platform = input.platform ?? process.platform;
  return await withRunScratch({ prefix: 'devkit-document-views' }, async ({ root }) => {
    const sample = path.join(root, 'sample.md');
    await writeFile(sample, documentBlockSample());
    const reports: DocumentViewReport[] = [];
    for (const name of names) {
      const view = views[name];
      if (view === undefined)
        throw new Error(
          `there is no view ${name}; declared: ${Object.keys(views).join(', ') || 'none'}`,
        );
      const answers = documentViewAnswers(view, own);
      if (view.on !== undefined && !view.on.some((system) => system === platform)) {
        reports.push({
          view: name,
          findings: answers,
          notShown: `its command runs on ${view.on.join(', ')}`,
        });
        continue;
      }
      const shown = await shownText(input.root, view, sample);
      const seen =
        shown.text === undefined
          ? [{ block: 'the sample', message: shown.failed }]
          : judgeDocumentView(view, shown.text);
      reports.push({ view: name, findings: [...answers, ...seen], notShown: null });
    }
    return reports;
  });
}
