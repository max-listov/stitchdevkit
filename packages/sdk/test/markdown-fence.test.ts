import { describe, expect, test } from 'bun:test';
import { proseMask } from '../src/markdown-fence.ts';

describe('markdown-fence proseMask', () => {
  test('a four-backtick block containing a three-backtick sample stays fenced until the four-backtick close', () => {
    const lines = [
      'before prose',
      '````markdown',
      '```',
      'inside inner sample',
      '```',
      'still inside outer fence',
      '````',
      'after prose',
    ];
    expect(proseMask(lines)).toEqual([
      true,
      false,
      false,
      false,
      false,
      false,
      false,
      true,
    ]);
  });

  test('tilde fences match CommonMark length and character rules', () => {
    const lines = ['prose', '~~~~', '```', '~~~', 'still fenced', '~~~~', 'prose again'];
    expect(proseMask(lines)).toEqual([true, false, false, false, false, false, true]);
  });

  test('CRLF lines with trailing carriage returns open and close fences identically to LF lines', () => {
    const lines = [
      'before\r',
      '````markdown\r',
      '```\r',
      'sample\r',
      '```\r',
      '````  \r',
      'after\r',
    ];
    expect(proseMask(lines)).toEqual([true, false, false, false, false, false, true]);
  });

  test('inline backtick code spans do not open a fence', () => {
    const lines = ['```inline```', 'still prose'];
    expect(proseMask(lines)).toEqual([true, true]);
  });
});
