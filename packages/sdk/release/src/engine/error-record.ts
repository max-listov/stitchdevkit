/** An error as a record writes it: its name and its message, or the value as text. */
export function errorRecordText(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}
