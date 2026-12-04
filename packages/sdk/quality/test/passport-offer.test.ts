import { describe, expect, test } from 'bun:test';
import type { z } from 'zod';
import { DeclaredDomainSchema } from '../src/passport-declared-schema.ts';
import type { DeclaredChannelsSchema } from '../src/passport-offer.ts';
import { PassportSchema } from '../src/passport-schema.ts';

type DeclaredChannel = z.infer<typeof DeclaredChannelsSchema>[number];

const telegram: DeclaredChannel = {
  id: 'bot',
  medium: 'telegram',
  bot: 'example_bot',
  writesTo: 'project-users',
  engine: 'ready',
};

const blocker = { text: 'no payment path', recorded: '2026-09-28' };

function issues(domain: unknown): { path: PropertyKey[]; message: string }[] {
  const result = DeclaredDomainSchema.safeParse(domain);
  return result.success ? [] : result.error.issues;
}

describe('the channels a product writes through', () => {
  test('a declaration with channels is valid, and one without stays valid', () => {
    expect(
      DeclaredDomainSchema.parse({
        channels: [
          telegram,
          {
            id: 'owners',
            medium: 'email',
            writesTo: 'project-owners',
            engine: 'missing',
          },
          {
            id: 'ads',
            medium: 'paid',
            writesTo: 'project-users',
            engine: 'ready',
          },
        ],
      }).channels,
    ).toHaveLength(3);
    expect(DeclaredDomainSchema.parse({}).channels).toBeUndefined();
    /* A telegram channel with nothing to send yet has no bot to name. */
    expect(
      issues({ channels: [{ ...telegram, engine: 'missing', bot: undefined }] }),
    ).toEqual([]);
  });

  test('values outside the vocabulary are refused with the path to the field', () => {
    const invalid: [keyof DeclaredChannel, string][] = [
      ['medium', 'sms'],
      ['writesTo', 'everyone'],
      ['engine', 'maybe'],
    ];
    for (const [field, value] of invalid) {
      const found = issues({ channels: [{ ...telegram, [field]: value }] });
      expect(found[0]?.path).toEqual(['channels', 0, field]);
    }
    expect(issues({ channels: [{ ...telegram, bot: '@example_bot' }] })[0]?.path).toEqual(
      ['channels', 0, 'bot'],
    );
    /* The fleet has no opt-out, so the passport does not ask about one. */
    expect(issues({ channels: [{ ...telegram, optOut: 'ready' }] })).not.toEqual([]);
    /* A channel has no name of its own: it is called by its product. */
    expect(issues({ channels: [{ ...telegram, name: 'A nickname' }] })).not.toEqual([]);
  });

  test('a ready telegram channel without a bot is refused', () => {
    const found = issues({ channels: [{ ...telegram, bot: undefined }] });
    expect(found).toHaveLength(1);
    expect(found[0]?.path).toEqual(['channels', 0, 'bot']);
    expect(found[0]?.message).toContain('is missing');
  });

  test('a bot on a channel that is not telegram is refused', () => {
    const found = issues({
      channels: [{ ...telegram, medium: 'email', writesTo: 'project-owners' }],
    });
    expect(found[0]?.path).toEqual(['channels', 0, 'bot']);
  });

  test('a repeated channel id is refused at the repeat', () => {
    const found = issues({ channels: [telegram, { ...telegram, bot: 'other_bot' }] });
    expect(found).toHaveLength(1);
    expect(found[0]?.path).toEqual(['channels', 1, 'id']);
  });
});

describe('what a product offers', () => {
  test('sells and kind are accepted anywhere', () => {
    expect(
      PassportSchema.safeParse({
        schemaVersion: 1,
        identity: { repositoryId: 'example/example', policy: 'public-source' },
        domain: { offer: { sells: 'Video circles for Telegram', kind: 'bot' } },
      }).success,
    ).toBe(true);
  });

  test('blocker and lever carry the date they were written', () => {
    expect(issues({ offer: { blocker: { text: 'no payment path' } } })[0]?.path).toEqual([
      'offer',
      'blocker',
      'recorded',
    ]);
    expect(
      issues({ offer: { lever: { text: 'x', recorded: 'yesterday' } } })[0]?.path,
    ).toEqual(['offer', 'lever', 'recorded']);
    expect(
      issues({ offer: { blocker: { ...blocker, recorded: '2026-09-28 21:50 +07:00' } } }),
    ).toEqual([]);
  });

  test('an empty offer is refused rather than read as a statement', () => {
    expect(issues({ offer: {} })[0]?.path).toEqual(['offer']);
  });

  test('blocker and lever are refused outside a private half', () => {
    for (const identity of [
      { repositoryId: 'example/example', policy: 'public-source' },
      /* No policy is not an answer, so it is not private either. */
      { repositoryId: 'example/example' },
    ]) {
      const result = PassportSchema.safeParse({
        schemaVersion: 1,
        identity,
        domain: { offer: { sells: 'x', blocker, lever: blocker } },
      });
      expect(result.success).toBe(false);
      expect(result.error?.issues.map((issue) => issue.path)).toEqual([
        ['domain', 'offer', 'blocker'],
        ['domain', 'offer', 'lever'],
      ]);
    }
    /* A legacy client-source declaration is also not private and additionally refuses identity.policy. */
    const legacy = PassportSchema.safeParse({
      schemaVersion: 1,
      identity: { repositoryId: 'example/example', policy: 'client-source' },
      domain: { offer: { sells: 'x', blocker, lever: blocker } },
    });
    expect(legacy.success).toBe(false);
    expect(legacy.error?.issues.map((issue) => issue.path)).toEqual([
      ['domain', 'offer', 'blocker'],
      ['domain', 'offer', 'lever'],
      ['identity', 'policy'],
    ]);
  });

  test('a private half holds them, by its policy or by its source block', () => {
    for (const declaration of [
      { identity: { repositoryId: 'example/example-dev', policy: 'own-private' } },
      {
        identity: { repositoryId: 'example/example-dev' },
        source: {
          repositoryId: 'example/example',
          policy: 'public-source',
          documentationRoot: 'docs',
        },
      },
    ])
      expect(
        PassportSchema.safeParse({
          schemaVersion: 1,
          ...declaration,
          domain: { offer: { blocker, lever: blocker } },
        }).success,
      ).toBe(true);
  });
});
