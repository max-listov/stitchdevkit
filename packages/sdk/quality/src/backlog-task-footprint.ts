import { frontmatterOf } from './backlog-contract-corpus.ts';
import type { BacklogFinding } from './backlog-contract-schema.ts';
import { TaskFootprintSchema } from './task-footprint.ts';

/** One-line JSON is shared with task admission; an absent footprint imposes no scope. */
export function inspectTaskFootprint(file: string, text: string): BacklogFinding[] {
  const lines = frontmatterOf(text).split('\n');
  const index = lines.findIndex((line) => /^footprint:/.test(line));
  if (index < 0) return [];
  const line = lines[index] ?? '';
  const source = line.slice('footprint:'.length).trim();
  const base = { file, line: index + 2, repairable: false };
  let raw: unknown;
  try {
    raw = JSON.parse(source);
  } catch {
    return [
      {
        ...base,
        token: 'footprint',
        reason: 'task-footprint-invalid-json',
        hint: 'footprint must be one strict JSON object on the same header line',
      },
    ];
  }
  const parsed = TaskFootprintSchema.safeParse(raw);
  if (parsed.success) return [];
  return parsed.error.issues.map((issue) => ({
    ...base,
    token: ['footprint', ...issue.path].join('.'),
    reason: 'task-footprint-invalid',
    hint: issue.message,
  }));
}
