/**
 * The output of a stage that runs beside others, one marked line at a time.
 *
 * Stages of one wave write to the same terminal at once. Their bytes are cut into lines here and
 * each line is written whole with the name of its stage in front, so that a line of `lint` never
 * lands in the middle of a line of `check` and a reader of the log can tell who said what. A stage
 * that runs alone writes to the terminal itself, unmarked, as it always did.
 */
export interface StageLineWriter {
  /** Takes the next bytes of the stage's output; complete lines are written at once. */
  write(bytes: Uint8Array): void;
  /** The stage ended: a last line that had no newline is written whole. */
  end(): void;
}

export function stageLineWriter(
  stage: string,
  sink: (line: string) => void,
): StageLineWriter {
  const decoder = new TextDecoder('utf-8');
  let pending = '';
  const emit = (line: string) => sink(`[${stage}] ${line}\n`);
  return {
    write(bytes) {
      pending += decoder.decode(bytes, { stream: true });
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      for (const line of lines) emit(line);
    },
    end() {
      pending += decoder.decode();
      if (pending !== '') emit(pending);
      pending = '';
    },
  };
}
