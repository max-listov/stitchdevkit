import { describe, expect, test } from 'bun:test';
import type { ReleaseTransition } from '../src/release-transition.ts';
import {
  ReleaseCardPresentationSchema,
  ReleaseCardSchema,
} from '../src/release-transition-card/contract.ts';
import { describeReleaseTransition } from '../src/release-transition-card/describe.ts';
import {
  formatReleaseCardPlainText,
  formatReleaseCardTelegramHtml,
} from '../src/release-transition-card/format.ts';
import {
  ReleaseCardWordsSchema,
  releaseCardWords,
} from '../src/release-transition-card/words.ts';
import {
  cardPresentation,
  failedTransition,
  measuredAvailability,
  releaseTransition,
} from './fixtures/release-card.ts';

const text = (transition: ReleaseTransition, presentation = cardPresentation) =>
  formatReleaseCardPlainText(describeReleaseTransition(transition, presentation));

describe('a terminal release told as a card', () => {
  test('the card is plain data: a kind, a tone, lines with roles and the facts beside them', () => {
    const transition = releaseTransition();
    const card = describeReleaseTransition(transition, cardPresentation);
    expect(card.kind).toBe('released');
    expect(card.tone).toBe('success');
    expect(card.worthAnnouncing).toBeTrue();
    expect(card.title).toBe('Release verified');
    expect(card.lines.map((line) => line.kind)).toEqual([
      'project',
      'environment',
      'impact',
      'product',
      'component',
      'summary',
      'availability',
      'time',
    ]);
    expect(card.lines.find((line) => line.kind === 'component')).toEqual({
      kind: 'component',
      icon: '⚙️',
      label: 'Worker',
      text: '1.0.0 → 1.1.0',
      strong: false,
      componentId: 'worker',
    });
    expect(card.transition).toEqual(transition);
    // No line carries markup: the same card survives a store and serves every channel.
    expect(JSON.stringify(card.lines)).not.toMatch(/<b>|&amp;|&lt;/);
    expect(ReleaseCardSchema.parse(JSON.parse(JSON.stringify(card)))).toEqual(card);
  });

  test('one card reads the same in Telegram HTML and in plain text', () => {
    const card = describeReleaseTransition(releaseTransition(), cardPresentation);
    expect(formatReleaseCardTelegramHtml(card)).toEqual({
      parseMode: 'HTML',
      text: [
        '<b>🟢 Release verified</b>',
        '',
        '📦 <b>Example worker</b>',
        '🌍 <b>production</b>',
        '🟢 The new version was confirmed serving',
        '🏷️ 1.0.0 → 1.1.0',
        '⚙️ <b>Worker:</b> 1.0.0 → 1.1.0',
        '💬 Convert the complete track',
        '⚪ Interruption was not measured',
        '📅 13/11/2026, 13:00:00 GMT+07:00',
      ].join('\n'),
    });
    expect(formatReleaseCardPlainText(card)).toBe(
      [
        '🟢 Release verified',
        '',
        '📦 Example worker',
        '🌍 production',
        '🟢 The new version was confirmed serving',
        '🏷️ 1.0.0 → 1.1.0',
        '⚙️ Worker: 1.0.0 → 1.1.0',
        '💬 Convert the complete track',
        '⚪ Interruption was not measured',
        '📅 13/11/2026, 13:00:00 GMT+07:00',
      ].join('\n'),
    );
  });

  test('only the Telegram formatter escapes: plain text keeps what was written', () => {
    const card = describeReleaseTransition(
      releaseTransition({
        summary: {
          status: 'available',
          text: '<b>x & y</b>',
          source: { kind: 'commit-subject', sha: 'b'.repeat(40) },
        },
      }),
      {
        ...cardPresentation,
        project: '<owner>',
        components: [{ id: 'worker', label: '<worker>' }],
      },
    );
    const html = formatReleaseCardTelegramHtml(card).text;
    expect(html).toContain('💬 &lt;b&gt;x &amp; y&lt;/b&gt;');
    expect(html).toContain('<b>&lt;owner&gt;</b>');
    expect(html).toContain('<b>&lt;worker&gt;:</b>');
    expect(html).not.toContain('<owner>');
    const plain = formatReleaseCardPlainText(card);
    expect(plain).toContain('💬 <b>x & y</b>');
    expect(plain).toContain('📦 <owner>');
  });

  test('a rollback and a rejection have their own titles', () => {
    const rollback = describeReleaseTransition(
      releaseTransition({ command: 'rollback' }),
      cardPresentation,
    );
    expect(rollback.kind).toBe('rolled-back');
    expect(rollback.title).toBe('Rollback verified');
    const rejected = describeReleaseTransition(
      failedTransition({ outcome: 'rejected', impact: 'nothing-changed' }),
      cardPresentation,
    );
    expect(rejected.kind).toBe('rejected');
    expect(rejected.tone).toBe('failure');
    expect(rejected.title).toBe('Release rejected');
  });

  test('a project replaces single phrases, or brings a whole language with its date format', () => {
    const renamed = describeReleaseTransition(releaseTransition(), {
      ...cardPresentation,
      words: { released: 'Shipped' },
    });
    expect(renamed.title).toBe('Shipped');
    expect(renamed.lines.find((line) => line.kind === 'impact')?.text).toBe(
      'The new version was confirmed serving',
    );
    const german = Object.fromEntries(
      Object.keys(releaseCardWords()).map((name) => [name, `de:${name} {ms}`]),
    );
    const card = describeReleaseTransition(
      releaseTransition({ serviceAvailability: measuredAvailability(120) }),
      ReleaseCardPresentationSchema.parse({
        ...cardPresentation,
        words: ReleaseCardWordsSchema.parse(german),
        dateLocale: 'de-DE',
      }),
    );
    expect(card.title).toBe('de:released {ms}');
    expect(card.lines.find((line) => line.kind === 'availability')?.text).toBe(
      'de:measured 120 (de:resolution 100)',
    );
    expect(card.lines.at(-1)?.text).toBe('13.11.2026, 13:00:00 GMT+07:00');
    // A phrase left undefined keeps the built-in one.
    expect(releaseCardWords({ released: undefined }).released).toBe('Release verified');
  });

  test('silence is a field of the card, not a missing card', () => {
    const noOp = describeReleaseTransition(
      releaseTransition({
        outcome: 'no-op',
        impact: 'nothing-changed',
        product: { before: '1.0.0', after: '1.0.0' },
        components: [],
        stages: [],
      }),
      cardPresentation,
    );
    expect(noOp.kind).toBe('no-op');
    expect(noOp.tone).toBe('neutral');
    expect(noOp.worthAnnouncing).toBeFalse();
    expect(noOp.title).toBe('Release changed nothing');
    expect(noOp.lines.map((line) => line.kind)).not.toContain('stage');

    const before = { sha: 'a'.repeat(40), version: '1.0.0' };
    const undeclared = releaseTransition({
      components: [
        { id: 'worker', switched: false, before, after: before },
        {
          id: 'migrations',
          switched: true,
          before,
          after: { sha: 'b'.repeat(40), version: '1.1.0' },
        },
      ],
    });
    const quiet = describeReleaseTransition(undeclared, cardPresentation);
    expect(quiet.kind).toBe('released');
    expect(quiet.worthAnnouncing).toBeFalse();
    expect(quiet.lines.find((line) => line.kind === 'component')?.text).toBe(
      'unchanged · 1.0.0',
    );
    // A rollback that switched nothing declared is still news.
    expect(
      describeReleaseTransition({ ...undeclared, command: 'rollback' }, cardPresentation)
        .worthAnnouncing,
    ).toBeTrue();
  });

  test('recovery needs an older incident of another invocation and a verified run', () => {
    const incident = { invocationId: 'invocation-0', at: '2026-11-13T05:00:00.000Z' };
    const recovered = describeReleaseTransition(
      releaseTransition({ command: 'rollback', components: [] }),
      cardPresentation,
      incident,
    );
    expect(recovered.kind).toBe('recovered');
    expect(recovered.title).toBe('Release incident resolved');
    expect(recovered.worthAnnouncing).toBeTrue();
    expect(recovered.lines.find((line) => line.kind === 'rollback')?.text).toBe(
      'Rollback verified',
    );
    for (const other of [
      { invocationId: 'invocation-1', at: '2026-11-13T05:00:00.000Z' },
      { invocationId: 'invocation-0', at: '2026-11-13T06:00:00.000Z' },
      { invocationId: 'invocation-0', at: '2026-11-13T07:00:00.000Z' },
    ])
      expect(
        describeReleaseTransition(releaseTransition(), cardPresentation, other).kind,
      ).toBe('released');
    expect(
      describeReleaseTransition(failedTransition(), cardPresentation, incident).kind,
    ).toBe('failed');
  });

  test('a failure names its stage and only the version confirmed serving', () => {
    const kept = text(failedTransition());
    expect(kept).toContain('🔴 Release failed');
    expect(kept).toContain('🟢 The previous version kept serving');
    expect(kept).toContain('⚙️ Worker: unchanged · 1.0.0');
    expect(kept).toContain('💥 Stopped at: candidate');
    expect(kept).not.toContain('1.1.0');
    expect(kept).not.toContain('Rolled back');

    const unverified = text(
      releaseTransition({
        outcome: 'failed',
        failedStage: 'verify',
        impact: 'new-version-serving-unverified',
        stages: ['activated', 'failed'],
      }),
    );
    expect(unverified).toContain('🟠 The new version serves without final verification');
    expect(unverified).toContain('⚙️ Worker: 1.0.0 → 1.1.0 · unverified');

    const rolledBack = text(
      failedTransition({ failedStage: 'verify', stages: ['activated', 'rolled-back'] }),
    );
    expect(rolledBack).toContain('↩️ Rolled back after the failure');
  });

  test('an unknown impact or switch is said as unknown, never as unchanged', () => {
    const before = { sha: 'a'.repeat(40), version: '1.0.0' };
    const after = { sha: 'b'.repeat(40), version: '1.1.0' };
    const unknownImpact = text(
      releaseTransition({
        outcome: 'failed',
        failedStage: 'activate',
        impact: 'unknown',
        components: [{ id: 'worker', switched: null, before, after }],
      }),
    );
    expect(unknownImpact).toContain('⚪ Serving state is unconfirmed');
    expect(unknownImpact).toContain('🏷️ previous · 1.0.0; serving version unconfirmed');
    expect(unknownImpact).toContain(
      '⚙️ Worker: previous · 1.0.0; serving version unconfirmed',
    );
    expect(unknownImpact).not.toContain('unchanged');
    const unknownSwitch = text(
      releaseTransition({
        outcome: 'failed',
        failedStage: 'verify',
        impact: 'new-version-serving-unverified',
        components: [{ id: 'worker', switched: null, before, after }],
      }),
    );
    expect(unknownSwitch).toContain('⚙️ Worker: 1.1.0 · switch unconfirmed');
    expect(text(releaseTransition({ components: [] }))).toContain(
      '⚙️ Worker: version unconfirmed',
    );
  });

  test('a stage that is not an engine identifier never reaches the card', () => {
    for (const failedStage of ['Error: connect to 10.0.0.1 refused', 'Verify', 'a b'])
      expect(text(failedTransition({ failedStage }))).toContain(
        '💥 Stopped at: stage unconfirmed',
      );
    expect(text(failedTransition({ failedStage: null }))).toContain(
      '💥 Stopped at: stage unconfirmed',
    );
  });

  test('an omitted summary is silent, an unavailable one is said', () => {
    expect(text(releaseTransition({ summary: { status: 'none' } }))).not.toContain('💬');
    const unavailable = describeReleaseTransition(
      releaseTransition({
        summary: { status: 'unavailable', reason: 'source-unavailable' },
      }),
      cardPresentation,
    );
    expect(unavailable.lines.find((line) => line.kind === 'summary')).toMatchObject({
      icon: '⚪',
      text: 'Release summary unavailable',
    });
    expect(JSON.stringify(unavailable.lines)).not.toContain('source-unavailable');
  });

  test('every availability state is distinct, and a measured duration is an upper bound', () => {
    const states: ReleaseTransition['serviceAvailability'][] = [
      measuredAvailability(0),
      measuredAvailability(240),
      {
        status: 'not-measured',
        interruptionMs: null,
        targetBindingStrategy: 'disruptive',
      },
      {
        status: 'incomplete',
        interruptionMs: null,
        targetBindingStrategy: 'disruptive',
        sampleCount: 3,
      },
      {
        status: 'unavailable',
        interruptionMs: null,
        targetBindingStrategy: 'disruptive',
        reason: 'internal-host.private/no-probe',
      },
      {
        status: 'observer-failed',
        interruptionMs: null,
        targetBindingStrategy: 'disruptive',
        sampleCount: 0,
        reasons: ['internal-host.private/secret'],
      },
    ];
    const lines = states.map((serviceAvailability) => {
      const card = describeReleaseTransition(
        releaseTransition({ serviceAvailability }),
        cardPresentation,
      );
      const line = card.lines.find((candidate) => candidate.kind === 'availability');
      if (!line) throw new Error('availability line missing');
      // Probe reasons are internal and stay out of every line.
      expect(JSON.stringify(card.lines)).not.toContain('internal-host');
      return formatReleaseCardPlainText({ ...card, lines: [line] })
        .split('\n')
        .at(-1);
    });
    expect(new Set(lines).size).toBe(states.length);
    expect(lines[0]).toBe('⏱️ Interruption: none observed');
    expect(lines[1]).toBe(
      '⏱️ Interruption: at most 240 ms on the observed grid (sample interval 100 ms)',
    );
    expect(lines[2]).toBe('⚪ Interruption was not measured');
  });

  test('a card longer than its channel loses the end of its summary, then its last lines', () => {
    const card = describeReleaseTransition(
      releaseTransition({
        summary: {
          status: 'available',
          text: 'x'.repeat(400),
          source: { kind: 'commit-subject', sha: 'b'.repeat(40) },
        },
      }),
      cardPresentation,
    );
    const whole = formatReleaseCardTelegramHtml(card).text;
    expect(whole).toContain('x'.repeat(400));
    const shortened = formatReleaseCardTelegramHtml(card, { maxLength: 300 }).text;
    expect(shortened.length).toBeLessThanOrEqual(300);
    expect(shortened).toMatch(/💬 x+…\n/);
    expect(shortened).toContain('📅 13/11/2026');
    expect(shortened).toContain('⚪ Interruption was not measured');
    const dropped = formatReleaseCardPlainText(card, { maxLength: 110 });
    expect(dropped.length).toBeLessThanOrEqual(110);
    expect(dropped.split('\n').slice(-2)).toEqual([
      '…',
      '📅 13/11/2026, 13:00:00 GMT+07:00',
    ]);
    expect(() => formatReleaseCardPlainText(card, { maxLength: 20 })).toThrow(
      'release-card-too-long',
    );
  });

  test('a presentation that cannot be rendered is refused where it is declared', () => {
    const refused = (change: object) =>
      ReleaseCardPresentationSchema.safeParse({ ...cardPresentation, ...change }).success;
    expect(refused({})).toBeTrue();
    expect(refused({ timeZone: 'Mars/Olympus' })).toBeFalse();
    // The card speaks English and a project brings its own words: there is no language to choose.
    expect(refused({ locale: 'en' })).toBeFalse();
    expect(refused({ dateLocale: 'not a tag' })).toBeFalse();
    expect(refused({ components: [] })).toBeFalse();
    expect(
      refused({
        components: [
          { id: 'worker', label: 'A' },
          { id: 'worker', label: 'B' },
        ],
      }),
    ).toBeFalse();
    expect(refused({ words: { released: '' } })).toBeFalse();
    expect(refused({ words: { unknownPhrase: 'x' } })).toBeFalse();
  });
});
