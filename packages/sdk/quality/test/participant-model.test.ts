import { expect, test } from 'bun:test';
import {
  ParticipantModelSchema,
  participantModelStateOf,
} from 'stitchdevkit/quality/backlog';
import { participantSchema } from '../src/participant-identity.ts';
import { inspectParticipantIdentity } from '../src/participant-identity-audit.ts';

const identity = {
  role: 'authored',
  harness: 'Example Harness',
  at: '2026-10-15 12:00 +07:00',
};

test('ingress and participant validation share exact model bytes and explicit unknown', () => {
  for (const model of ['', 'gpt-6.1-sol', 'Opus 5.5', 'runtime/provider:model.42']) {
    expect(ParticipantModelSchema.parse(model)).toBe(model);
    expect(participantSchema('public-source').parse({ ...identity, model }).model).toBe(
      model,
    );
    expect(participantModelStateOf(model)).toBe(model === '' ? 'unknown' : 'known');
  }
  expect(participantModelStateOf(undefined)).toBe('absent');
});

test('unknown is never inferred from null, absence or placeholder prose', () => {
  for (const model of [undefined, null, ' ', 'not reported', 'unknown', '?', 42]) {
    expect(ParticipantModelSchema.safeParse(model).success).toBe(false);
    expect(
      participantSchema('public-source').safeParse({ ...identity, model }).success,
    ).toBe(false);
    if (model !== undefined) expect(() => participantModelStateOf(model)).toThrow();
  }
  const missing = participantSchema('public-source').safeParse(identity);
  expect(missing.success).toBe(false);
  if (!missing.success) expect(missing.error.issues[0]?.path).toEqual(['model']);
});

test('the shared model parser does not supply or rewrite ingress facts', () => {
  const ingress = { model: 'not reported', source: 'unavailable runtime trace' };
  expect(ParticipantModelSchema.safeParse(ingress.model).success).toBe(false);
  expect(ingress).toEqual({ model: 'not reported', source: 'unavailable runtime trace' });
  expect(
    participantSchema('public-source').safeParse({
      role: 'authored',
      name: 'Example author',
      model: '',
      at: identity.at,
    }).success,
  ).toBe(false);
});

test('the raw YAML audit preserves known, explicit unknown, absent and null separately', () => {
  for (const [field, valid] of [
    ['model: gpt-6.1-sol', true],
    ["model: ''", true],
    ['', false],
    ['model: null', false],
    ['model:', false],
    ['model: not reported', false],
  ]) {
    const text = `---\ncreated: ${identity.at}\nparticipants:\n  - role: authored\n    harness: Example Harness\n    ${field}\n    at: ${identity.at}\n---\n`;
    const audit = inspectParticipantIdentity({
      file: 'docs/backlog/inbox/2026-10-15-example.md',
      text,
      policy: 'public-source',
      since: identity.at,
    });
    expect(audit.entries).toBe(1);
    expect(audit.issues.some((issue) => issue.field === 'model')).toBe(!valid);
  }
});
