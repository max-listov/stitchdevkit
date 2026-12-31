import { z } from 'zod';

const words = (longest: number) => z.string().trim().min(1).max(longest);

/** A measured number, or null where nothing was measured. A gap is never drawn as zero. */
const ChartValueSchema = z.number().nonnegative().nullable();

const TIME =
  /^\d{4}-\d{2}-\d{2}(?: (?:[01]\d|2[0-3]):\d{2}(?::\d{2})?(?: [+-]\d{2}:\d{2})?)?$/;

/**
 * The instant a time of a chart names, in milliseconds, or null where it is not a time.
 * A time without an offset is read as UTC.
 */
export function chartInstant(time: string): number | null {
  if (!TIME.test(time)) return null;
  const [day = '', clock = '00:00', offset = '+00:00'] = time.split(' ');
  const instant = Date.parse(`${day}T${clock}${offset}`);
  const midnight = Date.parse(`${day}T00:00Z`);
  if (Number.isNaN(instant) || Number.isNaN(midnight)) return null;
  /* The parser may move the 30th of February to March. */
  return new Date(midnight).toISOString().startsWith(day) ? instant : null;
}

/** How a time is written, whatever it says: only the presence of a clock, seconds and an offset. */
const formOf = (time: string) =>
  time.replace(/\d/g, '0').replace(/ [+-](?=00:00$)/, ' +');

const TIME_FORMS = 'YYYY-MM-DD, or YYYY-MM-DD HH:MM[:SS] [+HH:MM]';

/** Where the numbers of a chart come from: a reader can go and read them again. */
export const ChartSourceSchema = z.strictObject({
  /** What was read or measured, and on what machine or in what account. */
  from: words(200),
  /** The time of the reading, not of the document. */
  at: words(40).refine((time) => chartInstant(time) !== null, {
    message: `not a time: ${TIME_FORMS}`,
  }),
});
export type ChartSource = z.output<typeof ChartSourceSchema>;

/** What every chart says of itself. */
const said = {
  title: words(120),
  /** What is counted, over what: it stands beside the title. */
  hint: words(200).optional(),
  /** Stands after every number: `%`, `min`, `USD`. */
  unit: words(12),
  source: ChartSourceSchema,
  /** What a gap means, in a word or two: `no record`. Needed where a value is null. */
  absent: words(40).optional(),
};

/** One named row of numbers of a `line` or `columns` chart, a value for every point of `x`. */
export const ChartSeriesSchema = z.strictObject({
  name: words(60),
  values: z.array(ChartValueSchema).min(2).max(400),
});
export type ChartSeries = z.output<typeof ChartSeriesSchema>;

/** `time`: points stand by their time. `names`: they stand evenly, in the given order. */
const ChartScaleSchema = z.enum(['time', 'names']);

/** A line over time or over ordered names: up to four on one axis. */
export const LineChartSchema = z.strictObject({
  kind: z.literal('line'),
  ...said,
  scale: ChartScaleSchema,
  x: z.array(words(40)).min(2).max(400),
  series: z.array(ChartSeriesSchema).min(1).max(4),
});
export type LineChart = z.output<typeof LineChartSchema>;

/** A column for every point. What a number is made of is told by `bars`. */
export const ColumnsChartSchema = z.strictObject({
  kind: z.literal('columns'),
  ...said,
  scale: ChartScaleSchema,
  x: z.array(words(40)).min(2).max(60),
  series: z.array(ChartSeriesSchema).length(1),
});
export type ColumnsChart = z.output<typeof ColumnsChartSchema>;

/** `cells` draws a value as cells a reader can count; `bars` is the usual look. */
const ChartLookSchema = z.enum(['bars', 'cells']).default('bars');

/**
 * A name with one number, or with a number for each of `parts`. A part that was not measured leaves no whole, so
 * only `value` may be null.
 */
export const ChartRowSchema = z.strictObject({
  name: words(80),
  value: ChartValueSchema.optional(),
  values: z.array(z.number().nonnegative()).min(2).max(4).optional(),
  note: words(80).optional(),
});
export type ChartRow = z.output<typeof ChartRowSchema>;

/** Names compared by how much they have. A row may say what its number is made of. */
export const BarsChartSchema = z.strictObject({
  kind: z.literal('bars'),
  ...said,
  look: ChartLookSchema,
  /** The names of `values`, the same for every row that has them. */
  parts: z.array(words(60)).min(2).max(4).optional(),
  rows: z.array(ChartRowSchema).min(1).max(16),
});
export type BarsChart = z.output<typeof BarsChartSchema>;

type Where = readonly (string | number)[];

function refuse(context: z.RefinementCtx, where: Where, message: string): void {
  context.addIssue({ code: 'custom', path: [...where], message });
}

const namesOf = (named: readonly { readonly name: string }[]) =>
  named.map(({ name }) => name);

function judgeNames(
  names: readonly string[],
  field: string,
  context: z.RefinementCtx,
): void {
  names.forEach((name, at) => {
    if (names.indexOf(name) !== at)
      refuse(context, [field, at], `"${name}" is named twice`);
  });
}

function wrongTime(
  time: string,
  form: string,
  instant: number | null,
  before: number,
): string | null {
  if (instant === null) return `"${time}" is not a time: ${TIME_FORMS}`;
  if (formOf(time) !== form) return 'all times of a chart are written in one form';
  return instant > before ? null : `"${time}" does not come after the one before it`;
}

/** Names the first wrong time alone: what follows it would be judged against a wrong one. */
function judgeTimes(x: readonly string[], context: z.RefinementCtx): void {
  const form = formOf(x[0] ?? '');
  let before = Number.NEGATIVE_INFINITY;
  for (const [at, time] of x.entries()) {
    const instant = chartInstant(time);
    const wrong = wrongTime(time, form, instant, before);
    if (wrong !== null) {
      refuse(context, ['x', at], wrong);
      return;
    }
    before = instant ?? before;
  }
}

function judgeValues(
  values: readonly (number | null)[],
  absent: string | undefined,
  where: Where,
  context: z.RefinementCtx,
): void {
  if (values.every((value) => value === null))
    refuse(context, where, 'nothing was measured here: leave it out');
  else if (values.includes(null) && absent === undefined)
    refuse(context, ['absent'], 'a value is null: say in absent what the gap means');
}

function judgePoints(chart: LineChart | ColumnsChart, context: z.RefinementCtx): void {
  if (chart.scale === 'time') judgeTimes(chart.x, context);
  else judgeNames(chart.x, 'x', context);
  judgeNames(namesOf(chart.series), 'series', context);
  chart.series.forEach(({ values }, at) => {
    const where = ['series', at, 'values'];
    if (values.length !== chart.x.length)
      refuse(context, where, `${values.length} values for ${chart.x.length} points of x`);
    judgeValues(values, chart.absent, where, context);
  });
}

function judgeRow(
  { value, values }: ChartRow,
  parts: readonly string[] | undefined,
  where: Where,
  context: z.RefinementCtx,
): void {
  if (values === undefined) {
    if (value === undefined)
      refuse(
        context,
        where,
        'has no number: write value, or values with one for each part',
      );
    return;
  }
  const at = [...where, 'values'];
  if (value !== undefined)
    refuse(context, where, 'has both value and values: write one of them');
  if (parts !== undefined && values.length !== parts.length)
    refuse(context, at, `${values.length} values for ${parts.length} parts`);
  if (values.every((part) => part === 0))
    refuse(context, at, 'the whole is zero: leave the row out');
}

/** Cells are counted: a share of a hundred in a row of one number, and one unit each in a row of parts. */
function judgeCells({ rows, unit }: BarsChart, context: z.RefinementCtx): void {
  const inParts = rows.filter(({ values }) => values !== undefined).length;
  if (inParts === rows.length) return;
  if (inParts > 0)
    refuse(context, ['look'], 'cells need value in every row, or values in every row');
  else if (unit !== '%' || rows.some(({ value }) => (value ?? 0) > 100))
    refuse(
      context,
      ['look'],
      'cells show a share of a hundred: the unit is % and no value is over 100',
    );
}

function judgeBars(chart: BarsChart, context: z.RefinementCtx): void {
  const { rows, parts, absent, look } = chart;
  judgeNames(namesOf(rows), 'rows', context);
  if (parts !== undefined) judgeNames(parts, 'parts', context);
  rows.forEach((row, at) => {
    judgeRow(row, parts, ['rows', at], context);
  });
  const hasParts = rows.some(({ values }) => values !== undefined);
  if (hasParts && parts === undefined)
    refuse(context, ['parts'], 'a row has values: name its parts here');
  if (!hasParts && parts !== undefined)
    refuse(context, ['parts'], 'no row has values: leave parts out');
  if (!hasParts && rows.length === 1)
    refuse(context, ['rows'], 'one number is not compared with anything: add a row');
  const single = rows.flatMap(({ value }) => (value === undefined ? [] : [value]));
  if (!hasParts) judgeValues(single, absent, ['rows'], context);
  else if (single.includes(null) && absent === undefined)
    refuse(context, ['absent'], 'a value is null: say in absent what the gap means');
  if (look === 'cells') judgeCells(chart, context);
}

const CHART_KINDS = 'line, columns or bars';

/** Why a chart of an unknown kind is refused. `parts` was a kind of its own before 0.338.0. */
function unknownKind(input: unknown): string {
  const kind = z.looseObject({ kind: z.unknown() }).safeParse(input).data?.kind;
  return kind === 'parts'
    ? 'parts is written as bars now: "kind": "bars", with the same parts and rows'
    : `is one of ${CHART_KINDS}`;
}

/** A chart (`chart`): `kind` says what the numbers are, and the reader draws it. */
export const ChartSchema = z
  .discriminatedUnion('kind', [LineChartSchema, ColumnsChartSchema, BarsChartSchema], {
    error: ({ code, input }) =>
      code === 'invalid_union' ? unknownKind(input) : undefined,
  })
  .superRefine((chart, context) => {
    switch (chart.kind) {
      case 'line':
      case 'columns':
        return judgePoints(chart, context);
      case 'bars':
        return judgeBars(chart, context);
    }
  });
export type Chart = z.output<typeof ChartSchema>;

const EarlierPartsSchema = z.looseObject({ kind: z.literal('parts') });

/**
 * A chart said or written before 0.338.0, as it is written now: `parts` was a kind of its own with the same rows.
 * An answer of an agent cannot be written again, so what was drawn once is still drawn.
 */
export function chartAsWrittenNow(raw: unknown): unknown {
  const earlier = EarlierPartsSchema.safeParse(raw);
  return earlier.success ? { ...earlier.data, kind: 'bars' } : raw;
}

/** The most values a chart inside a tile has, by its kind: more of them do not fit its width. */
const TILE_VALUES = { line: 120, columns: 31, bars: 6, parts: 4 };

/** The small chart inside a tile of `metrics`: the shape of the numbers, with no words of its own. */
export const MetricChartSchema = z
  .strictObject({
    kind: z.enum(['line', 'columns', 'bars', 'parts']),
    values: z.array(ChartValueSchema).min(2).max(120),
    /** Which value the number of the tile is, counted from 0. The last one, where it is not said. */
    mark: z.number().int().nonnegative().optional(),
  })
  .superRefine(({ kind, values, mark }, context) => {
    const most = TILE_VALUES[kind];
    if (values.length > most)
      refuse(context, ['values'], `${kind} in a tile has at most ${most} values`);
    if (values.every((value) => value === null))
      refuse(context, ['values'], 'nothing was measured here: leave the chart out');
    if (kind === 'parts') {
      if (values.includes(null))
        refuse(context, ['values'], 'a whole has no part that was not measured');
      if (values.every((value) => value === 0))
        refuse(context, ['values'], 'the whole is zero: leave the chart out');
      if (mark !== undefined) refuse(context, ['mark'], 'parts have no marked value');
    } else if (mark !== undefined && typeof values[mark] !== 'number')
      refuse(context, ['mark'], 'there is no value there');
  });
export type MetricChart = z.output<typeof MetricChartSchema>;
