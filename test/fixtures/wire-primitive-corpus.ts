/*
 * The strings the shared primitives are judged on, written once so the package test and the
 * equality test of the two copies ask the same questions. The corpus is built, not sampled: a few
 * valid values, then every way of getting one of them wrong that a real writer or a hand edit
 * produces (case, length, a stray character, whitespace, a newline that `$` must not forgive, a
 * look-alike from another script, a prefix). Nothing here is random, so a red run is reproducible.
 */

const ALPHABET = '0123456789abcdef';

/** `length` hex characters from a fixed linear sequence: stable, and not a run of one character. */
function hexOf(length: number, seed: number): string {
  let state = seed;
  let text = '';
  for (let index = 0; index < length; index++) {
    state = (state * 1103515245 + 12345) % 2147483648;
    text += ALPHABET[state % 16];
  }
  return text;
}

/** Valid and invalid candidates for a lower-case hexadecimal name of exactly `length` characters. */
export function hexCorpus(length: number): string[] {
  const valid = [
    '0'.repeat(length),
    'f'.repeat(length),
    ALPHABET.repeat(Math.ceil(length / 16)).slice(0, length),
    hexOf(length, 1),
    hexOf(length, 2),
    hexOf(length, 3),
  ];
  const wrong: string[] = ['', 'x', '0x', 'g'.repeat(length), ' '.repeat(length)];
  for (const value of valid) {
    wrong.push(
      value.toUpperCase(),
      `${value.slice(0, 1).toUpperCase()}${value.slice(1)}`,
      `${value.slice(0, -1)}G`,
      `g${value.slice(1)}`,
      value.slice(0, -1),
      value.slice(1),
      `${value}0`,
      `0${value}`,
      `${value}${value}`,
      ` ${value}`,
      `${value} `,
      `${value}\n`,
      `\n${value}`,
      `${value.slice(0, 7)}\n${value.slice(7)}`,
      `${value}\t`,
      `sha256:${value}`,
      `${value.slice(0, 5)}​${value.slice(5)}`,
      `${value.slice(0, 5)}０${value.slice(6)}`,
      `${value.slice(0, 5)}ａ${value.slice(6)}`,
      `${value.slice(0, 5)}-${value.slice(6)}`,
    );
  }
  return [...valid, ...wrong];
}

/** Instants and look-alikes: UTC, offsets, fractions, date-only, local time, and impossible dates. */
export const INSTANT_CORPUS: readonly string[] = [
  '2026-10-06T04:28:00Z',
  '2026-10-06T04:28:00.1Z',
  '2026-10-06T04:28:00.123Z',
  '2026-10-06T04:28:00.123456789Z',
  '2026-10-06T00:00:00Z',
  '2024-02-29T12:00:00Z',
  '2026-10-06T11:28:00+07:00',
  '2026-10-06T11:28:00.250+07:00',
  '2026-10-05T21:28:00-07:00',
  '2026-10-06T04:28:00+00:00',
  '2026-10-06T11:28:00+0700',
  '2026-10-06T11:28:00+07',
  '2026-10-06T04:28:00',
  '2026-10-06T04:28',
  '2026-10-06T04:28Z',
  '2026-10-06',
  '2026-10-06 04:28:00Z',
  '2026-10-06t04:28:00z',
  '2026-10-06T04:28:00z',
  '20261006T042800Z',
  '2026-13-06T04:28:00Z',
  '2026-02-29T12:00:00Z',
  '2026-10-32T04:28:00Z',
  '2026-10-06T24:00:00Z',
  '2026-10-06T04:60:00Z',
  '2026-10-06T04:28:60Z',
  '2026-10-06T04:28:00ZZ',
  ' 2026-10-06T04:28:00Z',
  '2026-10-06T04:28:00Z ',
  '2026-10-06T04:28:00Z\n',
  '1760000000',
  'now',
  '',
];
