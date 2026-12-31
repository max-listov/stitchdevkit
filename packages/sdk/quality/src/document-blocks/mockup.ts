import { z } from 'zod';
import { type CssRequest, cssRequests } from './mockup-css.ts';
import { type MarkupToken, readMarkup, readReferences } from './mockup-html.ts';

/** The longest `mockup`: many screens with their own style, or a few with small pictures in them. */
export const MOCKUP_MAX_CHARACTERS = 65_536;

const NO_PAGE = 'a mockup holds no other page';
const NO_LOAD = 'a mockup loads nothing: write the style in <style>';
const NO_SEND = 'a mockup sends nothing: draw the fields without a form';
const NO_WORDS = 'a browser shows the tags in it as words';

/** Elements a mockup may not have, each with its reason. */
const REFUSED_ELEMENTS = new Map<string, string>([
  ['script', 'a mockup runs no scripts: <details> opens and closes without one'],
  ['iframe', NO_PAGE],
  ['frame', NO_PAGE],
  ['frameset', NO_PAGE],
  ['object', NO_PAGE],
  ['embed', NO_PAGE],
  ['applet', NO_PAGE],
  ['form', NO_SEND],
  ['link', NO_LOAD],
  ['meta', 'a mockup is a piece of a page and says nothing of the whole'],
  ['base', 'a mockup is a piece of a page and says nothing of the whole'],
  ['xmp', NO_WORDS],
  ['noembed', NO_WORDS],
  ['noframes', NO_WORDS],
  ['plaintext', NO_WORDS],
]);

/** Attributes whose value is an address a browser opens or loads. */
const ADDRESS_ATTRIBUTES = new Set([
  'action',
  'attributionsrc',
  'background',
  'cite',
  'data',
  'formaction',
  'href',
  'longdesc',
  'manifest',
  'ping',
  'poster',
  'src',
  'usemap',
  'xlink:href',
]);
const PICTURE_LISTS = new Set(['srcset', 'imagesrcset']);
/** Attributes read as a style. All but `style` belong to `svg`. */
const STYLE_ATTRIBUTES = new Set([
  'clip-path',
  'cursor',
  'fill',
  'filter',
  'height',
  'marker',
  'marker-end',
  'marker-mid',
  'marker-start',
  'mask',
  'stroke',
  'style',
  'width',
]);

const NEVER_CLOSED = new Set([
  'area',
  'br',
  'col',
  'hr',
  'image',
  'img',
  'input',
  'param',
  'source',
  'track',
  'wbr',
]);
/** HTML lets these end without an end tag. */
const CLOSED_BY_WHAT_FOLLOWS = new Set([
  'body',
  'caption',
  'colgroup',
  'dd',
  'dt',
  'head',
  'html',
  'li',
  'optgroup',
  'option',
  'p',
  'rp',
  'rt',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'tr',
]);

interface Problem {
  readonly at: number;
  readonly message: string;
}

/** An address as a browser reads it: without the spaces around it and the line ends in it. */
const plainAddress = (address: string) =>
  address
    .replace(/[\t\r\n]/g, '')
    .trim()
    .toLowerCase();

const shown = (address: string) =>
  `"${address.length > 60 ? `${address.slice(0, 57)}…` : address}"`;

function addressProblem(address: string, link = false): string | null {
  const plain = plainAddress(address);
  if (plain.startsWith('#')) return null;
  if (/^(?:javascript|vbscript):/.test(plain))
    return `${shown(address)} — a mockup runs no scripts`;
  if (link)
    return `${shown(address)} — a mockup leads nowhere: a link is "#" or "#name" of a part of it`;
  if (plain.startsWith('data:image/')) return null;
  return `${shown(address)} — a mockup loads nothing: an address is "#name" of a part of it or "data:image/…"`;
}

function styleProblem(request: CssRequest): string | null {
  if (request.kind === 'import') return `@import — ${NO_LOAD}`;
  if (request.kind === 'indirect')
    return `${request.name}() — an address in a style is written out, not taken from elsewhere`;
  if (request.kind === 'window-height')
    return `${request.length} — the place of a mockup grows with it, so the height of the window has no end: give the height in px`;
  const problem = addressProblem(request.address);
  return problem === null ? null : `address in a style ${problem}`;
}

function styleProblems(css: string, at: number): Problem[] {
  return cssRequests(css).flatMap((request) => {
    const message = styleProblem(request);
    return message === null ? [] : [{ at: at + request.at, message }];
  });
}

type OpenTag = Extract<MarkupToken, { kind: 'open' }>;

function attributeProblems(tag: OpenTag): Problem[] {
  return tag.attributes.flatMap(({ name, value, at }) => {
    const said = `${name} of <${tag.name}>`;
    if (/^on[a-z]/.test(name))
      return [{ at, message: `${said} — a mockup runs no scripts` }];
    if (PICTURE_LISTS.has(name))
      return [{ at, message: `${said} — a mockup has one picture for every size: src` }];
    if (STYLE_ATTRIBUTES.has(name))
      return styleProblems(value, 0).map(({ message }) => ({
        at,
        message: `${said}: ${message}`,
      }));
    if (name === 'attributename' && ADDRESS_ATTRIBUTES.has(plainAddress(value)))
      return [{ at, message: `${said} — an address in a mockup does not change` }];
    if (!ADDRESS_ATTRIBUTES.has(name)) return [];
    const link = tag.name === 'a' || tag.name === 'area';
    const problem = addressProblem(value, link);
    return problem === null ? [] : [{ at, message: `${said} ${problem}` }];
  });
}

/** Reads the tags in their order and says what is open, so a mockup ends where its block ends. */
class Nesting {
  readonly #open: OpenTag[] = [];

  /** An `svg` reads its tags by other rules than HTML. */
  get drawing(): boolean {
    return this.#open.some(({ name }) => name === 'svg' || name === 'math');
  }

  open(tag: OpenTag): void {
    if (tag.selfClosing && (this.drawing || tag.name === 'svg')) return;
    if (!NEVER_CLOSED.has(tag.name) || this.drawing) this.#open.push(tag);
  }

  close(name: string, at: number): Problem[] {
    const from = this.#open.findLastIndex((tag) => tag.name === name);
    if (from === -1) return [{ at, message: `</${name}> closes nothing` }];
    return this.#left(this.#open.splice(from).slice(1));
  }

  end(): Problem[] {
    return this.#left(this.#open);
  }

  #left(tags: readonly OpenTag[]): Problem[] {
    return tags
      .filter(({ name }) => !CLOSED_BY_WHAT_FOLLOWS.has(name))
      .map(({ name, at }) => ({ at, message: `<${name}> is not closed` }));
  }
}

function markupProblems(html: string): Problem[] {
  const problems: Problem[] = [];
  const nesting = new Nesting();
  let draws = false;
  for (const token of readMarkup(html)) {
    if (token.kind === 'endless') {
      problems.push({ at: token.at, message: `${token.what} does not end` });
      return problems;
    }
    if (token.kind === 'close') {
      if (!REFUSED_ELEMENTS.has(token.name))
        problems.push(...nesting.close(token.name, token.at));
      continue;
    }
    if (token.kind === 'words') {
      if (nesting.drawing && /<[a-z!?/]/i.test(token.text))
        problems.push({
          at: token.at,
          message: `<${token.name}> in an <svg> holds a tag: only words may stand there`,
        });
      if (token.name === 'style')
        problems.push(
          ...styleProblems(
            nesting.drawing ? readReferences(token.text) : token.text,
            token.at,
          ),
        );
      continue;
    }
    if (token.name !== 'style') draws = true;
    problems.push(...attributeProblems(token));
    const refused = REFUSED_ELEMENTS.get(token.name);
    if (refused === undefined) nesting.open(token);
    else problems.push({ at: token.at, message: `<${token.name}> — ${refused}` });
  }
  problems.push(...nesting.end());
  if (!draws)
    problems.push({ at: 0, message: 'nothing to draw: a mockup is a piece of HTML' });
  return problems;
}

/** Problems named in one refusal. The rest are counted. */
const NAMED_PROBLEMS = 5;

/** What keeps a text from being drawn as a `mockup`, with the line of the block, or `null`. */
export function mockupRefusal(html: string): string | null {
  if (html.length > MOCKUP_MAX_CHARACTERS)
    return `${html.length} characters: a mockup holds at most ${MOCKUP_MAX_CHARACTERS}`;
  const problems = markupProblems(html).toSorted((left, right) => left.at - right.at);
  if (problems.length === 0) return null;
  const said = problems
    .slice(0, NAMED_PROBLEMS)
    .map(({ at, message }) => `line ${html.slice(0, at).split('\n').length}: ${message}`);
  const more = problems.length - said.length;
  return [...said, ...(more > 0 ? [`and ${more} more`] : [])].join('; ');
}

/**
 * A drawn interface (`mockup`): a piece of HTML, not JSON. The check is for the author, who learns what will
 * not be drawn. A program that draws the block keeps foreign code out itself, with a policy that allows no
 * script and no network.
 */
export const MockupSchema = z
  .string()
  .superRefine((html, context) => {
    const message = mockupRefusal(html);
    if (message !== null) context.addIssue({ code: 'custom', message });
  })
  .meta({
    description: `A piece of HTML, with <style> if needed. No scripts, no pages, no forms, no addresses that lead out; at most ${MOCKUP_MAX_CHARACTERS} characters. The text of the block is the HTML itself, not JSON.`,
    contentMediaType: 'text/html',
    maxLength: MOCKUP_MAX_CHARACTERS,
  });
export type Mockup = z.output<typeof MockupSchema>;
