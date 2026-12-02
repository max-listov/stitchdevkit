/** One captured line of a command with private keys, credentials in URLs, tokens and passwords removed. */
export function redactReleaseLog(value: string): string {
  return value
    .replace(
      /-----BEGIN [^-]+ PRIVATE KEY-----[\s\S]*?-----END [^-]+ PRIVATE KEY-----/g,
      '[redacted-private-key]',
    )
    .replace(/^[\s\S]*?-----END [^-]+ PRIVATE KEY-----/g, '[redacted-private-key]')
    .replace(/-----BEGIN [^-]+ PRIVATE KEY-----[\s\S]*$/g, '[redacted-private-key]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:)[^\s@/]+@/gi, '$1[redacted]@')
    .replace(/\bauthorization\s*[:=][^\r\n]*/gi, 'authorization=[redacted]')
    .replace(
      /\b[A-Z0-9_]*(?:TOKEN|PASSWORD|SECRET|API_KEY|AUTHORIZATION|PRIVATE_KEY|CREDENTIAL)[A-Z0-9_]*\s*=\s*(?:(["'])[\s\S]*?\1|[^\s]+)/g,
      (match) => `${match.slice(0, match.indexOf('=') + 1)}[redacted]`,
    )
    .replace(
      /\b(token|password|secret|api[_-]?key|authorization)\s*[:=]\s*[^\s]+/gi,
      '$1=[redacted]',
    );
}
