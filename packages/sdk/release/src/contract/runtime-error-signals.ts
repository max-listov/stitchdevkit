export function compileRuntimeErrorPatterns(patterns: string[]): RegExp[] {
  return patterns.map((pattern) => new RegExp(pattern, 'i'));
}

export function assertRuntimeErrorPatterns(patterns: string[], label: string): void {
  for (const pattern of patterns) {
    try {
      new RegExp(pattern, 'i');
    } catch (error) {
      throw new Error(`Invalid ${label} pattern: ${pattern}`, { cause: error });
    }
  }
}
