import { describe, expect, test } from 'bun:test';
import { codeWithoutComments } from '../src/source-comments.ts';

/**
 * A scanner that reads source as text finds the comments first.
 *
 * The release-boundary rule refuses a suite version named in files the consumer
 * maintains, and it read the whole file — so a comment saying which version
 * changed a signature was reported as a pin. What the rule protects is a value
 * that will go stale; what the comment carries is when the explanation beside
 * it became true. Dropping comments before the search separates the two, and
 * everything else has to survive the drop untouched.
 */
describe('code without comments', () => {
  test('drops line and block comments and keeps the code around them', () => {
    const source = [
      '// pinned in 0.21.1',
      'const version = "1.2.3"; // trailing',
      '/* 0.21.1 changed this */',
      'const other = 4; /* inline */ const third = 5;',
    ].join('\n');

    const code = codeWithoutComments('project.ts', source);

    expect(code).not.toContain('0.21.1');
    expect(code).toContain('"1.2.3"');
    expect(code).toContain('const third = 5;');
  });

  /* A comment is dropped, not collapsed into its neighbours. */
  test('a block comment still separates the tokens it stood between', () => {
    expect(codeWithoutComments('a.ts', 'const/*x*/value = 1;')).toBe('const value = 1;');
  });

  test('keeps a version that only looks like a comment', () => {
    const source = [
      'const note = "// 0.21.1";',
      "const glob = '/* 0.21.1 */';",
      'const template = `see 0.21.1`;',
    ].join('\n');

    expect(codeWithoutComments('a.ts', source)).toBe(source);
  });

  /* `${}` re-enters code, and code inside it may open another template. */
  test('reads a nested template as the code and string it is', () => {
    /* Assembled: a fixture that spells the interpolation out is itself a finding. */
    const dollar = '$';
    const source = `const a = \`x${dollar}{ \`y${dollar}{ z /* c */ }\` }// 0.21.1\`;`;

    const code = codeWithoutComments('a.ts', source);

    expect(code).toContain('// 0.21.1`');
    expect(code).not.toContain('/* c */');
  });

  /**
   * A regex is scanned, not skipped: `/[/*]/` would otherwise open a block
   * comment and swallow the code after it. That failure direction is the silent
   * one — a version in real code would stop being reported.
   */
  test('a slash inside a regular expression does not open a comment', () => {
    const source = 'const re = /[/*]/; const pinned = "0.21.1";';

    expect(codeWithoutComments('a.ts', source)).toBe(source);
  });

  test('a slash that divides is not a regular expression', () => {
    const source = 'const half = total / 2; // 0.21.1\nconst rest = 1;';

    const code = codeWithoutComments('a.ts', source);

    expect(code).not.toContain('0.21.1');
    expect(code).toContain('const rest = 1;');
  });

  test('hash comments are dropped only outside quotes', () => {
    const source = ['key: value # 0.21.1', 'other: "a # b"', 'third: 0.21.1'].join('\n');

    const code = codeWithoutComments('deploy.yml', source);

    expect(code).toContain('"a # b"');
    expect(code).toContain('third: 0.21.1');
    expect(code.split('\n')[0]).toBe('key: value ');
  });

  /*
   * An unrecognised file keeps every byte. A caller then reads a comment as
   * code, which is what happened before this module existed — never the
   * reverse, where a file would quietly stop being searched.
   */
  test('a file whose syntax is unknown is returned unchanged', () => {
    const source = '{"note": "// 0.21.1"}';

    expect(codeWithoutComments('component-graph.json', source)).toBe(source);
    expect(codeWithoutComments('NOTES.md', '<!-- 0.21.1 -->')).toBe('<!-- 0.21.1 -->');
  });

  test('an unterminated comment or string ends with the file', () => {
    expect(codeWithoutComments('a.ts', 'const a = 1; /* 0.21.1')).toBe('const a = 1;  ');
    expect(codeWithoutComments('a.ts', 'const a = "0.21.1')).toBe('const a = "0.21.1');
  });
});
