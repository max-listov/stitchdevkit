/** A byte count as an operator reads it: gibibytes with two decimals. */
export function gibibytes(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
}
