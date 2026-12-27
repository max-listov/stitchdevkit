import { expect, test } from 'bun:test';
import { judgePublicTypecheck } from '../scripts/packaged-consumer-typecheck.ts';

const CONTROL =
  "public-type-error.ts(1,7): error TS2322: Type 'string' is not assignable to type 'number'.";
const judge = (exitCode: number | null, diagnostics: string) =>
  judgePublicTypecheck({ label: 'bundler/DOM', exitCode, diagnostics, stderr: '' });

test('a pass is the control alone, refused by the compiler', () => {
  expect(judge(1, CONTROL)).toEqual([]);
  expect(judge(2, CONTROL)).toEqual([]);
});

test('any other diagnostic is an export that does not compile, with the control still firing', () => {
  const broken =
    "public-import.ts(3,1): error TS2305: Module 'x' has no exported member 'y'.";
  const failures = judge(1, `${broken}\n${CONTROL}`);
  expect(failures).toEqual([`bundler/DOM: ${broken}\n`]);
});

test('a run that does not refuse the control proves nothing about strictness', () => {
  expect(judge(0, '')).toEqual(['bundler/DOM: strict negative control failed (0): ']);
  // The compiler stopped at a global failure before reaching the control: also not a pass.
  const global = 'error TS5083: Cannot read file tsconfig.public.json.';
  expect(judge(1, global)).toEqual([
    `bundler/DOM: strict negative control failed (1): ${global}`,
  ]);
  expect(judge(null, '')).toEqual([
    'bundler/DOM: strict negative control failed (null): ',
  ]);
});
