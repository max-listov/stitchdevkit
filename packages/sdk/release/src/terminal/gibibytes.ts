const MIB = 1024 ** 2;
const GIB = 1024 ** 3;
const SMALL_BYTES_THRESHOLD = GIB / 10;

/** A byte count as an operator reads it: gibibytes with two decimals. */
export function gibibytes(bytes: number): string {
  return `${(bytes / GIB).toFixed(2)} GiB`;
}

/** A byte count formatted in MiB below 0.1 GiB so small candidates never read 0.00 GiB. */
export function humanBytes(bytes: number): string {
  if (bytes < SMALL_BYTES_THRESHOLD) {
    return `${(bytes / MIB).toFixed(1)} MiB`;
  }
  return gibibytes(bytes);
}
