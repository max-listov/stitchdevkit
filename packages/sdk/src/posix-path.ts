/** Pure POSIX path normalization matching `path.posix.normalize` without `node:path`. */
export function normalizePosixPath(value: string): string {
  if (value.length === 0) return '.';
  const absolute = value.startsWith('/');
  const trailingSlash = value.endsWith('/');
  const segments: string[] = [];
  for (const part of value.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (segments.length > 0 && segments[segments.length - 1] !== '..') segments.pop();
      else if (!absolute) segments.push('..');
    } else {
      segments.push(part);
    }
  }
  let out = segments.join('/');
  if (!out && !absolute) out = '.';
  if (out && trailingSlash) out += '/';
  return (absolute ? '/' : '') + out;
}
