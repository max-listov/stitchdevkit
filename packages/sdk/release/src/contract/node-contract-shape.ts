import { z } from 'zod';

/*
 * Single-source contract builder for node observation contracts (`docs/architecture/node-contract.md`).
 *
 * One declaration produces three artifacts that cannot drift apart:
 * - `writer`: a strict Zod schema (`z.strictObject`, exact open-enum sets) used by the node when
 *   emitting responses;
 * - `reader`: a tolerant Zod schema (`z.object` that ignores unknown future keys, open enums that
 *   fold unknown values to `{ value: 'unknown', raw }`) published for external consumers;
 * - `jsonSchema`: a frozen reader JSON Schema representation used by evolution tests under
 *   `contracts/node/*.reader.json`.
 *
 * Pure browser-safe module: imports `zod` only.
 */

export interface UnknownEnumValue {
  readonly value: 'unknown';
  readonly raw: string;
}

export type OpenEnumValue<Value extends string> = Value | UnknownEnumValue;

export interface ReaderJsonDocument {
  readonly $schema?: string;
  readonly title?: string;
  readonly type?: string | readonly string[];
  readonly const?: string | number | boolean | null;
  readonly enum?: readonly string[];
  readonly 'x-devkit-open-enum'?: readonly string[];
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly pattern?: string;
  readonly properties?: Readonly<Record<string, ReaderJsonDocument>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean | ReaderJsonDocument;
  readonly items?: ReaderJsonDocument;
  readonly anyOf?: readonly ReaderJsonDocument[];
}

export interface ContractShape<
  Writer extends z.ZodType = z.ZodType,
  Reader extends z.ZodType = z.ZodType,
> {
  readonly writer: Writer;
  readonly reader: Reader;
  readonly jsonSchema: ReaderJsonDocument;
  readonly requiredInWriter: boolean;
  readonly requiredInReader: boolean;
}

export type WriterOf<Shape> =
  Shape extends ContractShape<infer Writer, z.ZodType> ? z.infer<Writer> : never;

export type ReaderOf<Shape> =
  Shape extends ContractShape<z.ZodType, infer Reader> ? z.infer<Reader> : never;

export function isUnknownEnumValue(value: unknown): value is UnknownEnumValue {
  return (
    typeof value === 'object' &&
    value !== null &&
    'value' in value &&
    'raw' in value &&
    value.value === 'unknown' &&
    typeof value.raw === 'string'
  );
}

export function contractPrimitive<Schema extends z.ZodType>(
  schema: Schema,
  jsonSchema: ReaderJsonDocument,
): ContractShape<Schema, Schema> {
  return {
    writer: schema,
    reader: schema,
    jsonSchema,
    requiredInWriter: true,
    requiredInReader: true,
  };
}

export function contractLiteral<const Value extends string | number | boolean>(
  value: Value,
): ContractShape<z.ZodLiteral<Value>, z.ZodLiteral<Value>> {
  const schema = z.literal(value);
  return {
    writer: schema,
    reader: schema,
    jsonSchema: { const: value },
    requiredInWriter: true,
    requiredInReader: true,
  };
}

/**
 * An extensible enumeration: the writer emits only known values; older readers map any
 * unrecognized future value to `{ value: 'unknown', raw }` instead of failing to parse.
 */
export function openEnum<const Values extends readonly [string, ...string[]]>(
  values: Values,
): ContractShape<
  z.ZodEnum<{ [K in Values[number]]: K }>,
  z.ZodPipe<z.ZodString, z.ZodTransform<OpenEnumValue<Values[number]>, string>>
> {
  const known = new Map<string, Values[number]>();
  for (const entry of values) known.set(entry, entry);
  const writer = z.enum(values);
  const reader = z
    .string()
    .min(1)
    .transform(
      (raw): OpenEnumValue<Values[number]> => known.get(raw) ?? { value: 'unknown', raw },
    );
  return {
    writer,
    reader,
    jsonSchema: {
      type: 'string',
      minLength: 1,
      'x-devkit-open-enum': [...values],
    },
    requiredInWriter: true,
    requiredInReader: true,
  };
}

/**
 * A closed enumeration: writer and reader accept the exact same finite set. Adding or removing a
 * member is a breaking change and requires a new major version.
 */
export function closedEnum<const Values extends readonly [string, ...string[]]>(
  values: Values,
): ContractShape<
  z.ZodEnum<{ [K in Values[number]]: K }>,
  z.ZodEnum<{ [K in Values[number]]: K }>
> {
  const schema = z.enum(values);
  return {
    writer: schema,
    reader: schema,
    jsonSchema: {
      type: 'string',
      enum: [...values],
    },
    requiredInWriter: true,
    requiredInReader: true,
  };
}

export function contractOptional<Writer extends z.ZodType, Reader extends z.ZodType>(
  shape: ContractShape<Writer, Reader>,
): ContractShape<z.ZodOptional<Writer>, z.ZodOptional<Reader>> {
  return {
    writer: shape.writer.optional(),
    reader: shape.reader.optional(),
    jsonSchema: shape.jsonSchema,
    requiredInWriter: false,
    requiredInReader: false,
  };
}

/**
 * A field added in a minor evolution: the current writer always emits it, while tolerant readers
 * tolerate older nodes that omit it.
 */
export function contractAdded<Writer extends z.ZodType, Reader extends z.ZodType>(
  shape: ContractShape<Writer, Reader>,
): ContractShape<Writer, z.ZodOptional<Reader>> {
  return {
    writer: shape.writer,
    reader: shape.reader.optional(),
    jsonSchema: shape.jsonSchema,
    requiredInWriter: true,
    requiredInReader: false,
  };
}

export function contractNullable<Writer extends z.ZodType, Reader extends z.ZodType>(
  shape: ContractShape<Writer, Reader>,
): ContractShape<z.ZodNullable<Writer>, z.ZodNullable<Reader>> {
  return {
    writer: shape.writer.nullable(),
    reader: shape.reader.nullable(),
    jsonSchema: { anyOf: [shape.jsonSchema, { type: 'null' }] },
    requiredInWriter: shape.requiredInWriter,
    requiredInReader: shape.requiredInReader,
  };
}

export function contractArray<Writer extends z.ZodType, Reader extends z.ZodType>(
  item: ContractShape<Writer, Reader>,
): ContractShape<z.ZodArray<Writer>, z.ZodArray<Reader>> {
  return {
    writer: z.array(item.writer),
    reader: z.array(item.reader),
    jsonSchema: { type: 'array', items: item.jsonSchema },
    requiredInWriter: true,
    requiredInReader: true,
  };
}

export function contractRecord<Writer extends z.ZodType, Reader extends z.ZodType>(
  value: ContractShape<Writer, Reader>,
): ContractShape<z.ZodRecord<z.ZodString, Writer>, z.ZodRecord<z.ZodString, Reader>> {
  return {
    writer: z.record(z.string(), value.writer),
    reader: z.record(z.string(), value.reader),
    jsonSchema: { type: 'object', additionalProperties: value.jsonSchema },
    requiredInWriter: true,
    requiredInReader: true,
  };
}

export function contractUnion<
  A extends ContractShape<z.ZodType, z.ZodType>,
  B extends ContractShape<z.ZodType, z.ZodType>,
>(
  members: readonly [A, B],
): ContractShape<
  z.ZodUnion<readonly [A['writer'], B['writer']]>,
  z.ZodUnion<readonly [A['reader'], B['reader']]>
>;
export function contractUnion<
  A extends ContractShape<z.ZodType, z.ZodType>,
  B extends ContractShape<z.ZodType, z.ZodType>,
  C extends ContractShape<z.ZodType, z.ZodType>,
>(
  members: readonly [A, B, C],
): ContractShape<
  z.ZodUnion<readonly [A['writer'], B['writer'], C['writer']]>,
  z.ZodUnion<readonly [A['reader'], B['reader'], C['reader']]>
>;
export function contractUnion<
  A extends ContractShape<z.ZodType, z.ZodType>,
  B extends ContractShape<z.ZodType, z.ZodType>,
  C extends ContractShape<z.ZodType, z.ZodType>,
  D extends ContractShape<z.ZodType, z.ZodType>,
>(
  members: readonly [A, B, C, D],
): ContractShape<
  z.ZodUnion<readonly [A['writer'], B['writer'], C['writer'], D['writer']]>,
  z.ZodUnion<readonly [A['reader'], B['reader'], C['reader'], D['reader']]>
>;
export function contractUnion<
  A extends ContractShape<z.ZodType, z.ZodType>,
  B extends ContractShape<z.ZodType, z.ZodType>,
  C extends ContractShape<z.ZodType, z.ZodType>,
  D extends ContractShape<z.ZodType, z.ZodType>,
  E extends ContractShape<z.ZodType, z.ZodType>,
>(
  members: readonly [A, B, C, D, E],
): ContractShape<
  z.ZodUnion<readonly [A['writer'], B['writer'], C['writer'], D['writer'], E['writer']]>,
  z.ZodUnion<readonly [A['reader'], B['reader'], C['reader'], D['reader'], E['reader']]>
>;
export function contractUnion(
  members: readonly [
    ContractShape<z.ZodType, z.ZodType>,
    ContractShape<z.ZodType, z.ZodType>,
    ...ContractShape<z.ZodType, z.ZodType>[],
  ],
): ContractShape<z.ZodType, z.ZodType> {
  const [first, second, ...rest] = members;
  return {
    writer: z.union([
      first.writer,
      second.writer,
      ...rest.map((member) => member.writer),
    ]),
    reader: z.union([
      first.reader,
      second.reader,
      ...rest.map((member) => member.reader),
    ]),
    jsonSchema: { anyOf: members.map((member) => member.jsonSchema) },
    requiredInWriter: true,
    requiredInReader: true,
  };
}

type WriterObjectShape<
  Fields extends Record<string, ContractShape<z.ZodType, z.ZodType>>,
> = {
  [K in keyof Fields]: Fields[K]['writer'];
};

type ReaderObjectShape<
  Fields extends Record<string, ContractShape<z.ZodType, z.ZodType>>,
> = {
  [K in keyof Fields]: Fields[K]['reader'];
};

function projectObjectFields<
  Fields extends Record<string, ContractShape<z.ZodType, z.ZodType>>,
>(fields: Fields, projection: 'writer'): WriterObjectShape<Fields>;
function projectObjectFields<
  Fields extends Record<string, ContractShape<z.ZodType, z.ZodType>>,
>(fields: Fields, projection: 'reader'): ReaderObjectShape<Fields>;
function projectObjectFields(
  fields: Record<string, ContractShape<z.ZodType, z.ZodType>>,
  projection: 'writer' | 'reader',
): Record<string, z.ZodType> {
  const projected: Record<string, z.ZodType> = {};
  for (const [key, field] of Object.entries(fields)) {
    projected[key] = field[projection];
  }
  return projected;
}

/**
 * Declares an object contract once: `writer` uses `z.strictObject(...)` to forbid stray keys,
 * `reader` uses `z.object(...)` to ignore unknown future keys, and `jsonSchema` allows
 * `additionalProperties: true` so frozen reader schemas remain forward-compatible.
 */
export function contractObject<
  Fields extends Record<string, ContractShape<z.ZodType, z.ZodType>>,
>(
  fields: Fields,
  options: { title?: string } = {},
): ContractShape<
  z.ZodObject<WriterObjectShape<Fields>, z.core.$strict>,
  z.ZodObject<ReaderObjectShape<Fields>, z.core.$strip>
> {
  const properties: Record<string, ReaderJsonDocument> = {};
  const required: string[] = [];

  for (const [key, field] of Object.entries(fields)) {
    properties[key] = field.jsonSchema;
    if (field.requiredInReader) required.push(key);
  }

  const writer = z.strictObject(projectObjectFields(fields, 'writer'));
  const reader = z.object(projectObjectFields(fields, 'reader'));
  const jsonSchema: ReaderJsonDocument = {
    ...(options.title ? { title: options.title } : {}),
    type: 'object',
    properties,
    ...(required.length > 0 ? { required: required.sort() } : {}),
    additionalProperties: true,
  };
  return {
    writer,
    reader,
    jsonSchema,
    requiredInWriter: true,
    requiredInReader: true,
  };
}

/** Freeze a top-level reader JSON Schema document with draft-2020-12 metadata. */
export function freezeReaderJsonDocument(
  title: string,
  shape: ContractShape<z.ZodType, z.ZodType>,
): ReaderJsonDocument {
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    title,
    ...shape.jsonSchema,
  };
}

/**
 * Closed coarse health condition paired with open operational `state` so an older observer can
 * always render status badges and alerts even when a newer node introduces a new fine-grained
 * state string.
 */
export const NodeAppConditionContract = closedEnum([
  'serving',
  'not-serving',
  'transitional',
  'absent',
  'unknown',
]);
export const NodeAppConditionSchema = NodeAppConditionContract.reader;
export type NodeAppCondition = z.infer<typeof NodeAppConditionSchema>;
