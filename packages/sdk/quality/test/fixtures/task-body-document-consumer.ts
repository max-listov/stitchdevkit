import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../../../test/fixtures/run-process.ts';
import { withCompilerSlot } from '../../../src/compiler-admission.ts';
import { compilerThreadArguments } from '../../../src/compiler-threads.ts';

const entry = 'stitchdevkit/quality/backlog';
const compiler = path.resolve(import.meta.dir, '../../../../../node_modules/.bin/tsc');

export async function verifyTaskBodyDocumentConsumer(consumer: string): Promise<void> {
  const checkFile = 'prospective-document.ts';
  await writeFile(
    path.join(consumer, checkFile),
    [
      "import { mkdir } from 'node:fs/promises';",
      `import { inspectDocumentBody } from '${entry}';`,
      "import { inspectBacklogContract } from 'stitchdevkit/quality/backlog';",
      "const root = './draft-checkout';",
      "const file = 'docs/backlog/inbox/2026-09-23-future.md';",
      "const date = '2026-09-23 12:00 +07:00';",
      "const markdown = ['---', 'title: Fixture', 'description: The proof is pending', 'status: inbox', 'created: ' + date, 'updated: ' + date, '---', '', '## What is needed', '', '- [ ] Pending proof.', ''].join('\\n');",
      'await mkdir(root);',
      "await Bun.write(root + '/.passport.json', JSON.stringify({ schemaVersion: 1, identity: { repositoryId: 'example' }, rules: { taskBodySince: date, vocabulary: 'ru' } }));",
      "const manifest = await Bun.file('node_modules/stitchdevkit/package.json').json();",
      "const exported = manifest.exports['./quality/backlog'];",
      "if (exported.default !== './quality/src/backlog-entry.js' || exported.types !== './types/quality/src/backlog-entry.d.ts') throw new Error('Unexpected public task body export');",
      'const findings = await inspectDocumentBody({ root, file, markdown });',
      "if (findings.length !== 1 || findings[0].reason !== 'checkbox-outside-plan-and-acceptance' || findings[0].line !== 11 || findings[0].file !== file) throw new Error(JSON.stringify(findings));",
      "if (await Bun.file(root + '/' + file).exists()) throw new Error('Prospective check wrote the future file');",
      "await mkdir(root + '/docs/backlog/inbox', { recursive: true });",
      "await Bun.write(root + '/' + file, markdown);",
      'const gate = await inspectBacklogContract({ root });',
      'if (JSON.stringify(gate.rawFindings.filter((finding) => finding.file === file)) !== JSON.stringify(findings)) throw new Error(JSON.stringify(gate.rawFindings));',
    ].join('\n'),
  );
  await requireProcess(['bun', checkFile], consumer);

  const typeFile = 'prospective-document-types.ts';
  await writeFile(
    path.join(consumer, typeFile),
    [
      `import { inspectDocumentBody } from '${entry}';`,
      "export const fromText = inspectDocumentBody({ root: 'checkout', file: 'draft.md', markdown: '' });",
      "export const fromFile = inspectDocumentBody({ file: 'saved.md', closing: true });",
      '// @ts-expect-error The checkout form requires the prepared Markdown.',
      "inspectDocumentBody({ root: 'checkout', file: 'draft.md' });",
      '// @ts-expect-error Only the saved document can be checked with a closing override.',
      "inspectDocumentBody({ root: 'checkout', file: 'draft.md', markdown: '', closing: true });",
    ].join('\n'),
  );
  await withCompilerSlot(() =>
    requireProcess(
      [
        compiler,
        '--strict',
        '--noEmit',
        '--skipLibCheck',
        '--target',
        'ESNext',
        '--module',
        'Preserve',
        '--moduleResolution',
        'Bundler',
        ...compilerThreadArguments(),
        typeFile,
      ],
      consumer,
    ),
  );
}
