import type {
  ReleaseCard,
  ReleaseCardLine,
  ReleaseCardTelegramMessage,
} from './contract.ts';

/** Telegram allows this many characters in one message. */
const TELEGRAM_MESSAGE_LIMIT = 4096;

/** Telegram HTML text nodes have three reserved characters. */
function telegramText(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function withIcon(icon: string, rest: string): string {
  return icon === '' ? rest : `${icon} ${rest}`;
}

function telegramLine(line: ReleaseCardLine): string {
  const text = telegramText(line.text);
  if (line.label !== null)
    return withIcon(
      telegramText(line.icon),
      `<b>${telegramText(line.label)}:</b> ${text}`,
    );
  return withIcon(telegramText(line.icon), line.strong ? `<b>${text}</b>` : text);
}

function telegramBody(card: ReleaseCard, lines: readonly ReleaseCardLine[]): string {
  return [
    `<b>${withIcon(telegramText(card.icon), telegramText(card.title))}</b>`,
    '',
    ...lines.map(telegramLine),
  ].join('\n');
}

/**
 * The lines that fit the channel's limit. The summary is the one long free text, so it is
 * shortened first; if the card is still too long, lines are dropped from the end of the body,
 * keeping the time, and an ellipsis line says so.
 */
function fitted(
  card: ReleaseCard,
  maxLength: number,
  render: (lines: readonly ReleaseCardLine[]) => string,
): readonly ReleaseCardLine[] {
  let lines: ReleaseCardLine[] = [...card.lines];
  const over = () => render(lines).length - maxLength;
  if (over() <= 0) return lines;
  const summary = lines.findIndex((line) => line.kind === 'summary');
  const current = lines[summary];
  if (current) {
    const characters = [...current.text];
    const kept = characters.slice(0, Math.max(1, characters.length - over() - 1));
    lines[summary] = { ...current, text: `${kept.join('').trimEnd()}…` };
  }
  const ellipsis: ReleaseCardLine = {
    kind: 'summary',
    icon: '',
    label: null,
    text: '…',
    strong: false,
  };
  while (over() > 0) {
    const time = lines.filter((line) => line.kind === 'time');
    const body = lines.filter((line) => line.kind !== 'time' && line !== ellipsis);
    if (body.length === 0)
      throw new Error(
        `release-card-too-long: the title and time alone exceed ${maxLength} characters`,
      );
    lines = [...body.slice(0, -1), ellipsis, ...time];
  }
  return lines;
}

/** The card as one Telegram HTML message; every value in it is escaped. */
export function formatReleaseCardTelegramHtml(
  card: ReleaseCard,
  options: { maxLength?: number } = {},
): ReleaseCardTelegramMessage {
  const render = (lines: readonly ReleaseCardLine[]) => telegramBody(card, lines);
  return {
    parseMode: 'HTML',
    text: render(fitted(card, options.maxLength ?? TELEGRAM_MESSAGE_LIMIT, render)),
  };
}

function plainLine(line: ReleaseCardLine): string {
  return withIcon(
    line.icon,
    line.label === null ? line.text : `${line.label}: ${line.text}`,
  );
}

/**
 * The card as text without markup: mail, a log, a channel with its own formatting. With
 * `maxLength` it is shortened the way the Telegram message is.
 */
export function formatReleaseCardPlainText(
  card: ReleaseCard,
  options: { maxLength?: number } = {},
): string {
  const render = (lines: readonly ReleaseCardLine[]) =>
    [withIcon(card.icon, card.title), '', ...lines.map(plainLine)].join('\n');
  return render(
    options.maxLength === undefined
      ? card.lines
      : fitted(card, options.maxLength, render),
  );
}
