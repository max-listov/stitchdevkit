import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  hexCorpus,
  INSTANT_CORPUS,
} from '../../../test/fixtures/wire-primitive-corpus.ts';
import {
  GitShaSchema,
  isGitSha,
  isSha256Hex,
  OffsetInstantSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../src/wire-primitives.ts';

/*
 * The shared primitives stand for the inline spellings a contract can write of the same rule: the
 * digest class in either order, with and without the `u` flag, and the `z.iso.datetime` calls. A
 * contract that names the shared schema accepts exactly what the inline spelling accepted. Each
 * schema is judged twice: on a list of values that must be taken and refused (the contract), and
 * on the whole corpus against those spellings (nothing the spelling accepts is refused and nothing
 * it refuses is accepted). `.optional()`, `.nullable()` and `.default()` stay at the use site and
 * are not the primitive's business.
 */

/** Every inline spelling of the same rule that a contract can write. */
const OLD_SHA256 = [
  /^[0-9a-f]{64}$/,
  /^[a-f0-9]{64}$/,
  /^[0-9a-f]{64}$/u,
  /^[a-f0-9]{64}$/u,
];
const OLD_GIT_SHA = [
  /^[0-9a-f]{40}$/,
  /^[a-f0-9]{40}$/,
  /^[0-9a-f]{40}$/u,
  /^[a-f0-9]{40}$/u,
];

/** Candidates on which `answer` disagrees with `expected`; an empty list is agreement. */
const disagreements = (
  corpus: readonly string[],
  answer: (value: string) => boolean,
  expected: (value: string) => boolean,
) => corpus.filter((value) => answer(value) !== expected(value));

const accepts = (schema: z.ZodType) => (value: string) => schema.safeParse(value).success;

describe('a SHA-256 digest is 64 lower-case hexadecimal characters and nothing else', () => {
  const digest = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

  test('it takes a digest and returns it unchanged', () => {
    expect(Sha256HexSchema.parse(digest)).toBe(digest);
    expect(Sha256HexSchema.parse('0'.repeat(64))).toBe('0'.repeat(64));
    expect(Sha256HexSchema.parse('f'.repeat(64))).toBe('f'.repeat(64));
  });

  test('it refuses every near miss a writer or a hand edit produces', () => {
    for (const refused of [
      '',
      digest.toUpperCase(),
      `${digest.slice(0, 63)}G`,
      digest.slice(1),
      `${digest}0`,
      ` ${digest}`,
      `${digest} `,
      `${digest}\n`,
      `sha256:${digest}`,
      `${digest.slice(0, 5)}０${digest.slice(6)}`,
      'a'.repeat(40),
    ])
      expect(Sha256HexSchema.safeParse(refused).success, JSON.stringify(refused)).toBe(
        false,
      );
  });

  test('it answers as every spelling it replaced did, on the whole corpus', () => {
    const corpus = hexCorpus(64);
    const taken = corpus.filter(accepts(Sha256HexSchema));
    expect(taken.length).toBeGreaterThan(5);
    expect(corpus.length - taken.length).toBeGreaterThan(50);
    for (const old of OLD_SHA256) {
      expect(disagreements(corpus, accepts(Sha256HexSchema), (v) => old.test(v))).toEqual(
        [],
      );
      expect(disagreements(corpus, isSha256Hex, (v) => old.test(v))).toEqual([]);
    }
  });

  test('negative control: a looser rule is caught by the same comparison', () => {
    const upperCaseToo = /^[0-9a-fA-F]{64}$/;
    expect(
      disagreements(hexCorpus(64), accepts(Sha256HexSchema), (v) => upperCaseToo.test(v))
        .length,
    ).toBeGreaterThan(0);
  });

  test('a git object name is not a digest and a digest is not a git object name', () => {
    expect(Sha256HexSchema.safeParse('a'.repeat(40)).success).toBe(false);
    expect(GitShaSchema.safeParse('a'.repeat(64)).success).toBe(false);
  });
});

describe('a git object name is 40 lower-case hexadecimal characters and nothing else', () => {
  const sha = '3ff7ea433c7773667e6057e3d491fa3f0733a501';

  test('it takes a name and returns it unchanged, and refuses an abbreviation or a case change', () => {
    expect(GitShaSchema.parse(sha)).toBe(sha);
    for (const refused of ['', sha.slice(0, 7), sha.toUpperCase(), `${sha}\n`, `${sha}0`])
      expect(GitShaSchema.safeParse(refused).success, JSON.stringify(refused)).toBe(
        false,
      );
  });

  test('it answers as every spelling it replaced did, on the whole corpus', () => {
    const corpus = hexCorpus(40);
    expect(corpus.filter(accepts(GitShaSchema)).length).toBeGreaterThan(5);
    for (const old of OLD_GIT_SHA) {
      expect(disagreements(corpus, accepts(GitShaSchema), (v) => old.test(v))).toEqual(
        [],
      );
      expect(disagreements(corpus, isGitSha, (v) => old.test(v))).toEqual([]);
    }
  });
});

describe('an instant in UTC ends in Z, and one with an offset names it with a colon', () => {
  test('UTC takes Z with or without fractional seconds and refuses everything that is not UTC', () => {
    for (const taken of [
      '2026-10-06T04:28:00Z',
      '2026-10-06T04:28:00.123Z',
      '2026-10-06T04:28:00.123456789Z',
      '2024-02-29T12:00:00Z',
    ])
      expect(UtcInstantSchema.parse(taken)).toBe(taken);
    for (const refused of [
      '2026-10-06T11:28:00+07:00',
      '2026-10-06T04:28:00',
      '2026-10-06T04:28',
      '2026-10-06',
      '2026-10-06 04:28:00Z',
      '2026-02-29T12:00:00Z',
      '2026-10-06T24:00:00Z',
      '2026-10-06T04:28:00Z\n',
      ' 2026-10-06T04:28:00Z',
      '1760000000',
      '',
    ])
      expect(UtcInstantSchema.safeParse(refused).success, JSON.stringify(refused)).toBe(
        false,
      );
  });

  test('an offset instant takes Z and a colon offset and refuses the basic forms', () => {
    for (const taken of [
      '2026-10-06T11:28:00+07:00',
      '2026-10-05T21:28:00-07:00',
      '2026-10-06T11:28:00.250+07:00',
      '2026-10-06T04:28:00Z',
    ])
      expect(OffsetInstantSchema.parse(taken)).toBe(taken);
    for (const refused of [
      '2026-10-06T11:28:00+0700',
      '2026-10-06T11:28:00+07',
      '2026-10-06T04:28:00',
      '2026-10-06',
      '',
    ])
      expect(
        OffsetInstantSchema.safeParse(refused).success,
        JSON.stringify(refused),
      ).toBe(false);
  });

  test('both answer as the inline call each replaced did, on the whole corpus', () => {
    expect(
      disagreements(INSTANT_CORPUS, accepts(UtcInstantSchema), accepts(z.iso.datetime())),
    ).toEqual([]);
    expect(
      disagreements(
        INSTANT_CORPUS,
        accepts(OffsetInstantSchema),
        accepts(z.iso.datetime({ offset: true })),
      ),
    ).toEqual([]);
    /* The two are different rules: the corpus holds values only the offset one takes. */
    expect(
      disagreements(
        INSTANT_CORPUS,
        accepts(UtcInstantSchema),
        accepts(OffsetInstantSchema),
      ).length,
    ).toBeGreaterThan(0);
  });
});

describe('a contract keeps deciding whether a value may be absent', () => {
  test('optional, nullable and default wrap the shared schema without changing what it takes', () => {
    const contract = z.strictObject({
      required: Sha256HexSchema,
      maybe: Sha256HexSchema.optional(),
      nullable: GitShaSchema.nullable(),
      defaulted: UtcInstantSchema.nullable().default(null),
    });
    const digest = 'a'.repeat(64);
    expect(contract.parse({ required: digest, nullable: null })).toEqual({
      required: digest,
      nullable: null,
      defaulted: null,
    });
    expect(contract.safeParse({ required: 'A'.repeat(64), nullable: null }).success).toBe(
      false,
    );
    expect(
      contract.safeParse({ required: digest, maybe: 'x', nullable: null }).success,
    ).toBe(false);
  });
});
