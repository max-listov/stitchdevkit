import { STATED_STAGES } from '../../src/task-header-fields.ts';

const LIVE = new RegExp(
  `(?:^|/)(?:backlog/(?:${STATED_STAGES.join('|')})|docs/outbox/[^/]+)/[^/]+\\.md$`,
);

/**
 * The text a fixture writes at `file`, with the title, description and date every open task owes
 * when the fixture is about something else and leaves them out. The date is older than the rules of
 * the suite, so it asks for nothing more. Any other file, a text without a header
 * and a field the fixture did write stay as they are.
 */
export function statedTask(file: string, text: string): string {
  if (!LIVE.test(file) || file.endsWith('/README.md')) return text;
  const eol = text.startsWith('---\r\n') ? '\r\n' : '\n';
  const header = /^---\r?\n([\s\S]*?)\r?\n?---(?:\r?\n|$)/.exec(text);
  if (header === null) return text;
  const lines = (header[1] ?? '').split(eol).filter((line) => line !== '');
  const has = (field: string) => lines.some((line) => line.startsWith(`${field}:`));
  if (!has('title')) lines.unshift('title: A fixture task');
  const after = lines.findIndex((line) => line.startsWith('title:')) + 1;
  lines.splice(
    after,
    0,
    ...(has('description') ? [] : ['description: The thing is not there']),
  );
  if (!has('created')) {
    const status = lines.findIndex((line) => line.startsWith('status:'));
    const at =
      status < 0 ? lines.findIndex((line) => line.startsWith('description:')) : status;
    lines.splice(at + 1, 0, 'created: 2026-08-01 12:00 +07:00');
  }
  return ['---', ...lines, '---', text.slice(header[0].length)].join(eol);
}
