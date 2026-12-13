import { SiteRefusal } from './scope.ts';

interface Rule {
  allow: boolean;
  specificity: number;
  parts: string[];
  exact: boolean;
}

/** Compare escaped octets consistently, preserving the difference between / and %2F. */
function normalize(value: string) {
  return value.replace(/[^\x21-\x7e]+|%[a-f0-9]{2}/giu, (part) => {
    if (!part.startsWith('%')) return encodeURIComponent(part);
    const char = String.fromCharCode(Number.parseInt(part.slice(1), 16));
    return /[a-z0-9._~-]/iu.test(char) ? char : part.toUpperCase();
  });
}

function ruleMatches(path: string, rule: Rule) {
  const [first, ...rest] = rule.parts;
  if (first === undefined || !path.startsWith(first)) return false;
  let cursor = first.length;
  for (const [index, part] of rest.entries()) {
    if (rule.exact && index === rest.length - 1)
      return path.endsWith(part) && path.length - part.length >= cursor;
    const match = path.indexOf(part, cursor);
    if (match < 0) return false;
    cursor = match + part.length;
  }
  return !rule.exact || path.length === cursor;
}

/** Merge groups for this agent. Only a missing specific group falls back to '*'. */
export function robotsRules(text: string, agent: string): (url: URL) => boolean {
  const specific: Rule[] = [];
  const fallback: Rule[] = [];
  let named = false;
  let hasDirectives = false;
  let agents = new Set<string>();
  if (text.trim().startsWith('<')) throw new SiteRefusal('robots-invalid');
  for (const line of text.split(/[\r\n]/u)) {
    const entry = line.split('#', 1)[0]?.trim();
    if (!entry) continue;
    const split = entry.indexOf(':');
    if (split < 0) continue;
    const key = entry.slice(0, split).trim().toLowerCase();
    const value = entry.slice(split + 1).trim();
    if (key === 'user-agent') {
      if (hasDirectives) agents = new Set();
      hasDirectives = false;
      agents.add(value.toLowerCase());
      if (agents.has(agent.toLowerCase())) named = true;
    } else if (key === 'allow' || key === 'disallow') {
      hasDirectives = true;
      if (!value) continue;
      const pattern = normalize(value.replace(/\$$/u, ''));
      const rule = {
        allow: key === 'allow',
        specificity: pattern.replaceAll('*', '').length,
        parts: pattern.split('*'),
        exact: value.endsWith('$'),
      };
      if (agents.has(agent.toLowerCase())) specific.push(rule);
      else if (agents.has('*')) fallback.push(rule);
    }
  }
  const rules = (named ? specific : fallback).sort(
    (a, b) => b.specificity - a.specificity || Number(b.allow) - Number(a.allow),
  );
  return (url) => {
    const path = normalize(url.pathname + url.search);
    return rules.find((rule) => ruleMatches(path, rule))?.allow ?? true;
  };
}

export function noindex(value: string): boolean {
  return /(?:^|[\s,])(?:noindex|none)(?:[\s,]|$)/iu.test(value);
}

/** Scope carries over a comma-separated agent's directives, not the next explicitly named agent. */
export function headerNoindex(header: string | null, agent: string): boolean {
  if (header === null) return false;
  let applies = true;
  for (const item of header.split(',')) {
    const prefix = /^\s*([a-z0-9_*-]+)\s*:\s*/iu.exec(item);
    const token = prefix?.[1]?.toLowerCase();
    if (
      token &&
      ![
        'max-snippet',
        'max-image-preview',
        'max-video-preview',
        'unavailable_after',
      ].includes(token)
    )
      applies = token === '*' || token === agent.toLowerCase();
    if (applies && noindex(item.slice(prefix?.[0].length))) return true;
  }
  return false;
}
