import { expect, test } from 'bun:test';
import { childFailureText } from '../src/transports/child-failure-text.ts';

/*
 * What a child on the node wrote is quoted bounded: a crash of a bundled program prints the line it
 * stopped on, and a minified line is the whole bundle. The generated runner writes its own refusal
 * as one line, so the bound is the only thing between some other crash and the operator's terminal.
 */
test('a child’s error output is quoted line by line, each line bounded', () => {
  const quoted = childFailureText(
    [`825 | ${'x'.repeat(5_000)}`, '', 'error: the reason'].join('\n'),
    'no output',
  );
  const lines = quoted.split('\n');
  expect(lines).toHaveLength(2);
  expect(lines[0]?.length).toBe(401);
  expect(lines[1]).toBe('error: the reason');
});

test('an output with nothing in it says the fallback, and a long one is bounded as a whole', () => {
  expect(childFailureText('\n   \n', 'ssh exited 255')).toBe('ssh exited 255');
  const many = childFailureText(
    Array.from({ length: 100 }, (_, index) => `line ${index}: ${'y'.repeat(100)}`).join(
      '\n',
    ),
    'no output',
  );
  expect(many.length).toBe(2_001);
  expect(many.startsWith('line 0: ')).toBe(true);
});
