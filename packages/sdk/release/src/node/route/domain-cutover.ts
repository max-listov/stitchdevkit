import { canonicalJson } from '../../../../src/canonical-serialization.ts';
import { nginxFileDirectives } from '../nginx/nginx-grammar.ts';

/** Remove exact accepted server names, preserving global directives and every unrelated raw byte. */
export function cutoverDomainServers(input: {
  contents: string;
  file: string;
  domains: readonly string[];
}): string {
  const entries = nginxFileDirectives(input.contents, input.file);
  const changes: Array<{ start: number; end: number; replacement: string }> = [];
  const found = new Set<string>();
  for (const entry of entries.filter(
    (one) => one.depth === 0 && one.directive.name === 'server',
  )) {
    const names = entries.filter(
      (one) =>
        one.depth === 1 &&
        one.directive.name === 'server_name' &&
        one.start > entry.start &&
        one.end < entry.end,
    );
    if (names.length !== 1) throw new Error('domain-cutover-server-names-unverifiable');
    const name = names[0];
    if (!name) throw new Error('domain-cutover-server-names-unavailable');
    const selected = name.directive.args.filter((domain) =>
      input.domains.includes(domain),
    );
    if (selected.length === 0) continue;
    for (const domain of selected) found.add(domain);
    const retained = name.directive.args.filter(
      (domain) => !input.domains.includes(domain),
    );
    if (retained.length === 0)
      changes.push({ start: entry.start, end: entry.end, replacement: '' });
    else
      for (const token of name.arguments)
        if (input.domains.includes(token.value))
          changes.push({ start: token.start, end: token.end, replacement: '' });
  }
  if (canonicalJson([...found].sort()) !== canonicalJson([...input.domains].sort()))
    throw new Error('domain-cutover-declared-names-missing');
  let contents = input.contents;
  for (const change of changes.sort((left, right) => right.start - left.start))
    contents = `${contents.slice(0, change.start)}${change.replacement}${contents.slice(change.end)}`;
  return contents;
}
