import { describe, expect, test } from 'bun:test';
import type { ReleaseTransition } from '../src/release-transition.ts';
import type {
  ReleaseCard,
  ReleaseCardLine,
} from '../src/release-transition-card/contract.ts';
import { describeReleaseTransition } from '../src/release-transition-card/describe.ts';
import {
  formatReleaseCardPlainText,
  formatReleaseCardTelegramHtml,
} from '../src/release-transition-card/format.ts';
import {
  cardPresentation,
  failedTransition,
  releaseTransition,
} from './fixtures/release-card.ts';

const twoComponents = {
  ...cardPresentation,
  components: [
    { id: 'frontend', label: 'Frontend', icon: '🖥️' },
    { id: 'backend', label: 'Backend', icon: '⚙️' },
  ],
};
const version = (name: string, sha: string) => ({ sha: sha.repeat(40), version: name });
const bothSwitched = releaseTransition({
  components: [
    {
      id: 'frontend',
      switched: true,
      before: version('1.0.0', 'a'),
      after: version('1.1.0', 'b'),
    },
    {
      id: 'backend',
      switched: true,
      before: version('1.0.0', 'a'),
      after: version('1.1.0', 'b'),
    },
  ],
});

/**
 * The shared card is a default, not a ceiling. Everything a project said in a card of its own
 * before it had this one is ordinary code over the card's data: no hook is asked for and no
 * line of the shared logic is copied.
 */
describe('a project keeps its own release card', () => {
  test('a title that names what was updated, from the declared labels of switched components', () => {
    const titled = (transition: ReleaseTransition): ReleaseCard => {
      const card = describeReleaseTransition(transition, twoComponents);
      if (card.kind !== 'released') return card;
      const labels = card.lines
        .filter((line) =>
          transition.components.some(
            (state) => state.id === line.componentId && state.switched === true,
          ),
        )
        .map((line) => line.label);
      return { ...card, title: `${labels.join(' and ')} updated` };
    };
    expect(titled(bothSwitched).title).toBe('Frontend and Backend updated');
    expect(titled(failedTransition()).title).toBe('Release failed');
  });

  test('one version line when every component moved between the same versions', () => {
    const card = describeReleaseTransition(bothSwitched, twoComponents);
    const components = card.lines.filter((line) => line.kind === 'component');
    const merged =
      new Set(components.map((line) => line.text)).size === 1
        ? card.lines.filter((line) => line.kind !== 'component')
        : card.lines;
    const text = formatReleaseCardPlainText({ ...card, lines: merged });
    expect(text).toContain('🏷️ 1.0.0 → 1.1.0');
    expect(text).not.toContain('Frontend:');
  });

  test('a headline that answers what serves users now, from the raw impact', () => {
    const headline = (card: ReleaseCard): string => {
      const rollback = card.transition.command === 'rollback';
      switch (card.transition.impact) {
        case 'unknown':
          return 'State of the release is unconfirmed';
        case 'new-version-serving':
          return rollback ? 'Rolled back and verified' : 'Released';
        case 'new-version-serving-unverified':
          return 'Activated, verification did not pass';
        case 'previous-version-serving':
          return 'Did not pass — the previous version serves';
        case 'nothing-changed':
          return card.kind === 'rejected' ? 'Rejected before activation' : 'No changes';
      }
    };
    const failed = describeReleaseTransition(failedTransition(), cardPresentation);
    expect(
      formatReleaseCardTelegramHtml({ ...failed, title: headline(failed) }).text,
    ).toStartWith('<b>🔴 Did not pass — the previous version serves</b>');
  });

  test('a card for a run that changed nothing, and lines of its own before the time', () => {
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
    // The default says "not news"; the project reads the field and decides for itself.
    expect(noOp.worthAnnouncing).toBeFalse();
    const own: ReleaseCardLine = {
      kind: 'summary',
      icon: '🤖',
      label: 'Workers',
      text: '4 started',
      strong: false,
    };
    const time = noOp.lines.findIndex((line) => line.kind === 'time');
    const lines = [...noOp.lines.slice(0, time), own, ...noOp.lines.slice(time)];
    const text = formatReleaseCardPlainText({ ...noOp, lines });
    expect(text).toStartWith('⚪ Release changed nothing');
    expect(text.split('\n').slice(-2)).toEqual([
      '🤖 Workers: 4 started',
      '📅 13/11/2026, 13:00:00 GMT+07:00',
    ]);
  });

  test('another channel is a formatter of a few lines over the same card', () => {
    const markdown = (card: ReleaseCard): string =>
      [
        `**${card.icon} ${card.title}**`,
        ...card.lines.map((line) =>
          line.label === null
            ? `${line.icon} ${line.strong ? `**${line.text}**` : line.text}`
            : `${line.icon} **${line.label}:** ${line.text}`,
        ),
      ].join('\n');
    const text = markdown(
      describeReleaseTransition(failedTransition(), cardPresentation),
    );
    expect(text).toStartWith('**🔴 Release failed**\n📦 **Example worker**');
    expect(text).toContain('💥 **Stopped at:** candidate');
    expect(text).not.toContain('<b>');
  });

  test('its own representation altogether, from the kind and the facts the card carries', () => {
    const subject = (card: ReleaseCard): string =>
      `[${card.kind}] ${card.transition.product.after ?? 'unversioned'} (${card.transition.invocationId})`;
    expect(
      subject(describeReleaseTransition(releaseTransition(), cardPresentation)),
    ).toBe('[released] 1.1.0 (invocation-1)');
  });
});
