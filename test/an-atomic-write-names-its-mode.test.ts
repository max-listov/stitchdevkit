import { expect, test } from 'bun:test';
import { isCallExpression, type Node, type SourceFile } from 'typescript/ast';
import {
  type Detector,
  type Finding,
  scanFixture,
  scanRepository,
} from './fixtures/syntax-scan.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const temp = temporaryRoots();

/*
 * `writeFileAtomic` makes a new file and renames it over the old one. Without a mode that file is `0600`,
 * also where a file every account could read stood before, and nothing shows it to the account that wrote it:
 * a service under a user of its own fails to start. So the call names the mode, and a file of a project goes
 * through `writeProjectFile` or `writeGeneratedFile` (`packages/sdk/src/project-file.ts`).
 */

const WRITES = /^writeFileAtomic(?:Sync)?$/u;

function inspect(file: string, sourceFile: SourceFile): Finding[] {
  const findings: Finding[] = [];
  const visit = (node: Node): undefined => {
    if (
      isCallExpression(node) &&
      WRITES.test(node.expression.getText(sourceFile)) &&
      !/\bmode\b/u.test(node.arguments[2]?.getText(sourceFile) ?? '')
    )
      findings.push({
        file,
        line: sourceFile.text.slice(0, node.getStart(sourceFile)).split('\n').length,
        reason: 'writes a file that only its owner can read; name its mode',
      });
    node.forEachChild(visit);
    return undefined;
  };
  visit(sourceFile);
  return findings;
}

const DETECTOR: Detector = { mentions: /writeFileAtomic/u, inspect };

test('every atomic write says who may read the file', async () => {
  const { findings, scanned } = await scanRepository(
    (file) => /^(?:packages|scripts)\//u.test(file) && !file.includes('/test/'),
    DETECTOR,
  );
  expect(scanned.size).toBeGreaterThan(500);
  expect(findings.map(({ file, line }) => `${file}:${line}`)).toEqual([]);
}, 120_000);

test('a write without a mode is found, and one that names it is not', async () => {
  const findings = await scanFixture(
    await temp('atomic-mode-'),
    [
      'declare function writeFileAtomic(...all: unknown[]): Promise<void>;',
      "await writeFileAtomic('a', 'text');",
      "await writeFileAtomic('a', 'text', { durability: 'none' });",
      "await writeFileAtomic('a', 'text', { mode: 0o600 });",
      'const mode = 0o644;',
      "await writeFileAtomic('a', 'text', { mode });",
      'export {};',
    ].join('\n'),
    DETECTOR,
  );
  expect(findings.map(({ line }) => line)).toEqual([2, 3]);
});
