import { expect, test } from 'bun:test';
import {
  GitShaSchema,
  OffsetInstantSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../packages/sdk/src/wire-primitives.ts';
import { hexCorpus, INSTANT_CORPUS } from './fixtures/wire-primitive-corpus.ts';

test('the owning primitive schemas accept and refuse their measured corpus', () => {
  const corpus = [...hexCorpus(64), ...hexCorpus(40), ...INSTANT_CORPUS];
  for (const schema of [
    GitShaSchema,
    OffsetInstantSchema,
    Sha256HexSchema,
    UtcInstantSchema,
  ]) {
    const accepted = corpus.filter((value) => schema.safeParse(value).success).length;
    expect(accepted).toBeGreaterThan(5);
    expect(corpus.length - accepted).toBeGreaterThan(50);
  }
  expect(Sha256HexSchema.safeParse('f'.repeat(64)).success).toBe(true);
  expect(Sha256HexSchema.safeParse('F'.repeat(64)).success).toBe(false);
  expect(GitShaSchema.safeParse('f'.repeat(40)).success).toBe(true);
  expect(GitShaSchema.safeParse('f'.repeat(39)).success).toBe(false);
});
