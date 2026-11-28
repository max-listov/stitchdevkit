/**
 * Example: programmatic quality verdict on a project directory declaring `.passport.json`.
 * Run: `bun examples/quality-check.ts [project-root]`
 */
import path from 'node:path';
import { evaluateQuality } from 'stitchdevkit/quality';
import { readPassport } from 'stitchdevkit/quality/passport';

const root = path.resolve(Bun.argv[2] ?? process.cwd());
const passport = await readPassport(root);
if (passport === null) {
  console.error(`No .passport.json found in ${root}`);
  process.exit(1);
}

const verdict = await evaluateQuality({ root });
console.log(
  JSON.stringify(
    {
      repositoryId: passport.identity.repositoryId,
      scannedFiles: verdict.scannedFiles,
      blockingFindings: verdict.blockingFindings.length,
      reviewOnlyFindings: verdict.reviewOnlyFindings.length,
      deferredRules: verdict.deferredRules,
    },
    null,
    2,
  ),
);
process.exit(verdict.blockingFindings.length === 0 ? 0 : 1);
