import type { FieldProblem, FieldProblemCode } from 'stitchkit/fields';

/** What a problem is about, for whoever says it in another language. */
export type WorkProblemArgs = FieldProblem['args'] & {
  /** The key of a field, or `fields` and `view` themselves, whose value has the wrong form. */
  readonly key?: string;
  /** Why the header is not YAML, in the words of the parser. */
  readonly reason?: string;
  /** Whether a `#` after a space took the rest of the line. */
  readonly hash?: boolean;
  /** What such a `#` took. */
  readonly rest?: string;
};

type WorkProblemCode = FieldProblemCode | 'header-unreadable' | 'word-cut';

const FORMS: Record<string, string> = {
  list: 'a list',
  map: 'names with values, `name: value`',
  text: 'a word',
  flag: '`true` or `false`',
  one: 'one field',
  two: 'one field or two',
};

const near = ({ near: word }: WorkProblemArgs): string =>
  word === undefined ? '' : ` Did you mean ${word}?`;

const known = (args: WorkProblemArgs, lead: string): string =>
  args.known === undefined || args.known.length === 0
    ? near(args)
    : ` ${lead} ${args.known.join(', ')}.${near(args)}`;

const field = ({ name }: WorkProblemArgs): string =>
  name === undefined ? 'a field' : `field "${name}"`;

const TEXTS: Record<WorkProblemCode, (args: WorkProblemArgs) => string> = {
  'header-unreadable': ({ reason, hash }) =>
    hash === true
      ? 'the header is not YAML: a `#` after a space begins a comment and took the rest of the line. Put the value in quotes: "Price #1"'
      : `the header is not YAML: ${reason ?? 'it cannot be read'}. A value with a sign of YAML in it stands in quotes: unit: "%"`,
  'word-cut': ({ word, rest }) =>
    `"${word}" ends at the \`#\`, and the rest is a comment. Put it in quotes: "${word} #${rest}"`,
  'name-missing': ({ word, near: type }) =>
    `a field has no name. Write - {name: ${word ?? 'Price'}, type: ${type ?? (word === undefined ? 'money' : 'text')}}`,
  'type-missing': (args) => `${field(args)} has no type.${known(args, 'There are')}`,
  'type-unknown': (args) =>
    `${field(args)}: this version does not know the type "${args.word}".${known(args, 'It knows')}`,
  'key-unknown': (args) =>
    `${field(args)}: this version does not know "${args.word}".${known(args, 'It knows')}`,
  'options-missing': (args) =>
    `${field(args)}: a choice needs its words, options: [yes, no]`,
  'options-not-list': (args) =>
    `${field(args)}: options are a list of words, options: [yes, no]`,
  'option-repeated': (args) =>
    `${field(args)}: "${args.word}" stands in options more than once`,
  'tone-unknown': (args) =>
    `${field(args)}: this version does not know the tone "${args.word}".${known(args, 'It knows')}`,
  'word-taken': (args) =>
    `${field(args)}: "${args.word}" already belongs to field "${args.other}". Give one of them another key`,
  'field-unknown': (args) =>
    `view.${args.place}: there is no field "${args.word}".${known(args, 'There are')}`,
  'type-unfit': (args) =>
    `view.${args.place}: "${args.name}" is ${args.word}, and this place takes ${args.known?.join(', ') ?? 'another type'}`,
  'sum-per-unit': (args) =>
    `view.sum: "${args.name}" is a price for a unit, and prices for a unit do not add up`,
  'place-unknown': (args) =>
    `view: this version does not know the place "${args.word}".${known(args, 'It knows')}`,
  'wrong-form': (args) => {
    const form = FORMS[args.expected ?? ''] ?? 'another form';
    if (args.name !== undefined)
      return `${field(args)}: ${args.key ?? 'it'} takes ${form}`;
    if (args.place !== undefined) return `view.${args.place} takes ${form}`;
    return args.key === undefined ? `a field takes ${form}` : `${args.key} takes ${form}`;
  },
};

export const workProblemText = (code: WorkProblemCode, args: WorkProblemArgs): string =>
  TEXTS[code](args);
