/** Browser-safe reader of a work: a document whose header describes the fields of its own records. */
import { type FieldProblemCode, readFields } from 'stitchkit/fields';
import { readWorkHeader } from './work-file-header.ts';
import { type WorkProblemArgs, workProblemText } from './work-file-text.ts';

export type { WorkProblemArgs } from './work-file-text.ts';

/** `error` is wrong in every version; a `warning` is a word this one does not know, and a later one may. */
export interface WorkProblem {
  readonly level: 'error' | 'warning';
  /** The line in the file, from one. */
  readonly line: number;
  readonly code: FieldProblemCode | 'header-unreadable' | 'word-cut';
  readonly args: WorkProblemArgs;
  /** English, for whoever mends the file; a window says it in its own language by `code` and `args`. */
  readonly text: string;
}

type Described = ReturnType<typeof readFields>;

export interface WorkFile {
  readonly id: string | null;
  readonly title: string | null;
  readonly fields: Described['fields'];
  readonly view: Described['view'];
  /** All of them at once, in the order of their lines. */
  readonly problems: WorkProblem[];
}

/** Whether a document is a work: its header describes fields or says `type: work`. */
export function isWorkFile(text: string): boolean {
  const header = readWorkHeader(text);
  return header !== null && (header.hasFields || header.type === 'work');
}

/**
 * Read what a work says of its fields. A place that is wrong is left out and named, and the rest is read; a header
 * that is not YAML describes nothing.
 */
export function readWorkFile(text: string): WorkFile {
  const header = readWorkHeader(text);
  const { fields, view, problems } = readFields({
    fields: header?.fields,
    view: header?.view,
  });
  const own = header?.problems ?? [];
  return {
    id: header?.id ?? null,
    title: header?.title ?? null,
    fields,
    view,
    problems: [
      ...own.map(({ code, line, args }) => ({
        level: code === 'word-cut' ? ('warning' as const) : ('error' as const),
        line,
        code,
        args,
        text: workProblemText(code, args),
      })),
      ...problems.map(({ level, code, path, args: told }) => {
        const last = path.at(-1);
        const args =
          code === 'wrong-form' && told.place === undefined && typeof last === 'string'
            ? { ...told, key: last }
            : told;
        return {
          level,
          line: header?.lineOf(path) ?? 1,
          code,
          args,
          text: workProblemText(code, args),
        };
      }),
    ].sort((left, right) => left.line - right.line),
  };
}
