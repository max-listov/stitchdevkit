import { constants } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type DocumentVocabulary,
  declaredVocabulary,
  writtenLabel,
} from '../../../quality/src/document-vocabulary.ts';
import { readPassport } from '../../../quality/src/passport.ts';
import { EpochCliError } from './cli-error.ts';

/**
 * The templates this DevKit ships. Their layout under this directory is their layout in
 * the project: `docs/epochs/README.md` here becomes `docs/epochs/README.md` there, so the
 * list of files is the directory itself and nothing else names them.
 */
export const SHIPPED_EPOCH_TEMPLATES = fileURLToPath(
  new URL('../../templates/epochs', import.meta.url),
);

async function templateFiles(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true }).catch(
    (cause: unknown) => {
      throw new EpochCliError(`no epoch templates at ${root}`, undefined, { cause });
    },
  );
  const files = entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)))
    .sort();
  if (files.length === 0) throw new EpochCliError(`${root} holds no epoch templates`);
  return files;
}

const SCRIPT_LINES = ['status', 'context', 'open', 'check', 'due'].map(
  (command) => `  "epoch:${command}": "bun scripts/release/epoch.ts ${command}"`,
);

function localizeEpochTemplate(
  relative: string,
  text: string,
  vocabulary: DocumentVocabulary,
): string {
  if (relative === 'docs/epochs/_template-journal.md') {
    return text
      .replace('| opened by |', `| ${vocabulary.epochAttribution.openedBy} |`)
      .replace('| closed by |', `| ${vocabulary.epochAttribution.closedBy} |`)
      .replace('## Epoch releases', `## ${writtenLabel(vocabulary, 'epochReleases')}`)
      .replace('## Epoch summary', `## ${writtenLabel(vocabulary, 'epochSummary')}`)
      .replace('`closed by`', `\`${vocabulary.epochAttribution.closedBy}\``);
  }
  if (relative === 'docs/epochs/_template-slice.md') {
    return text
      .replace('### Slice N —', `### ${writtenLabel(vocabulary, 'slice')} N —`)
      .replace('| conducted by |', `| ${vocabulary.epochAttribution.conductedBy} |`);
  }
  return text;
}

/**
 * Copy the shipped templates into the project, never over a file that exists: an existing
 * file is reported as kept unless `force` asks for it to be replaced. When `.passport.json`
 * declares a non-English vocabulary (such as `ru`), the journal and slice templates receive the
 * vocabulary's headings and attribution labels (`opened by`, `conducted by`, `closed by`).
 * What is wired by hand (the entry file, the package scripts) is printed, because only the
 * project knows where its release declaration is.
 */
export async function initEpochTemplates(input: {
  projectRoot: string;
  force: boolean;
  write: (line: string) => void;
  templateRoot?: string;
}): Promise<number> {
  const root = input.templateRoot ?? SHIPPED_EPOCH_TEMPLATES;
  const passport = await readPassport(input.projectRoot);
  const vocabulary = declaredVocabulary(passport?.rules?.vocabulary);
  const localize = vocabulary !== null && vocabulary.name !== 'en';
  for (const relative of await templateFiles(root)) {
    const source = path.join(root, relative);
    const target = path.join(input.projectRoot, relative);
    await mkdir(path.dirname(target), { recursive: true });
    try {
      if (
        localize &&
        (relative === 'docs/epochs/_template-journal.md' ||
          relative === 'docs/epochs/_template-slice.md')
      ) {
        const rendered = localizeEpochTemplate(
          relative,
          await readFile(source, 'utf8'),
          vocabulary,
        );
        await writeFile(target, rendered, { flag: input.force ? 'w' : 'wx' });
      } else {
        await copyFile(source, target, input.force ? 0 : constants.COPYFILE_EXCL);
      }
      input.write(`wrote ${relative}`);
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST'))
        throw error;
      input.write(`kept ${relative} (exists; --force replaces it)`);
    }
  }
  input.write(
    [
      'wire by hand:',
      'scripts/release/epoch.ts, one line with your release declaration:',
      '  process.exitCode = await runEpochCli({ project, projectRoot, args: Bun.argv.slice(2) });',
      'logs the node does not own and the numbers script go in the declaration, field `epochs`',
      'package.json scripts (your file stays yours; copy these):',
      ...SCRIPT_LINES,
    ].join('\n'),
  );
  return 0;
}
