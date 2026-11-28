import path from 'node:path';
import {
  CONSUMER_GATE_DECLARATION_PATH,
  ConsumerGateDeclarationSchema,
} from '../accountability/schemas.ts';
import type { runFiniteCommand } from '../command.ts';
import {
  CONSUMER_SCAN_TIMEOUT_MS,
  candidateReader,
  consumerFiles,
  readCandidate,
} from './consumer-tree.ts';
import { historicalReferencePurpose } from './reference-purpose.ts';
import type { HistoricalReference, StaleReference } from './schemas.ts';

/*
 * The updater owns the receipt, the vendored artifacts, the package files and
 * the lockfiles. A consumer typically also names those artifacts by hand, with
 * the version inside the file name — `candidate.identityFiles` and pinned names
 * in parity tests are the usual places. Those references survive the update
 * pointing at a name that no longer exists, and the failure is deferred to the
 * next release, where the cause is no longer obvious.
 *
 * The scan looks for the exact basenames the transaction is about to delete
 * rather than for the version string, so a changelog entry or a comment that
 * merely mentions a version is not reported.
 */

interface ConsumerReferenceScan {
  staleReferences: StaleReference[];
  historicalReferences: HistoricalReference[];
}

interface ReferenceScanInput {
  consumerRoot: string;
  removedFiles: readonly string[];
  ownedFiles: readonly string[];
  previousPins?: readonly string[];
}

/*
 * Paths the consumer has excluded from its own gate impact. Every line of this
 * report is work to do before the gate, so a path that cannot affect the gate
 * cannot carry that work — a digest recorded in a closed task, for example, is
 * a historical fact that must not change.
 *
 * The declaration is read rather than inferred: `impact.ignoredPaths` in
 * `project-config.ts` says the same thing, but lives in consumer TypeScript,
 * and reading it would mean executing consumer code. `gate.json` is data the
 * consumer already owns for exactly this purpose.
 */
async function readReferencePolicy(consumerRoot: string) {
  // tolerates: a gate declaration that cannot be read excludes nothing, so the report lists more references, never fewer.
  const declaration = ConsumerGateDeclarationSchema.safeParse(
    await Bun.file(path.join(consumerRoot, CONSUMER_GATE_DECLARATION_PATH))
      .json()
      .catch(() => null),
  );
  return declaration.success
    ? {
        excludedPaths: declaration.data.impact.excludedPaths,
        declarations: declaration.data.referencePurposes,
      }
    : { excludedPaths: [], declarations: [] };
}

/**
 * Report consumer-owned pins that this update makes stale.
 *
 * Two kinds exist and only one is visible by file name. A pinned **name**
 * disappears with the artifact it names. A pinned **digest** keeps a correct
 * file name and a value that no longer matches anything, so it is searched for
 * separately — otherwise it surfaces only when an evidence test happens to be
 * strict enough to fail.
 *
 * Read-only: the updater never edits consumer source, because both a name and a
 * digest can legitimately appear in prose or in a changelog.
 */
function createConsumerReferenceScanner(
  reader = candidateReader,
  execute?: typeof runFiniteCommand,
) {
  return async function scanConsumerReferences(
    input: ReferenceScanInput,
  ): Promise<ConsumerReferenceScan> {
    const needles = new Map<string, StaleReference['kind']>();
    for (const file of input.removedFiles) {
      const name = path.basename(file);
      if (name.length > 0) needles.set(name, 'name');
    }
    for (const pin of input.previousPins ?? []) {
      if (pin.length > 0 && !needles.has(pin)) needles.set(pin, 'digest');
    }
    if (needles.size === 0) return { staleReferences: [], historicalReferences: [] };
    const skipped = new Set([
      ...input.ownedFiles,
      ...input.removedFiles.map((file) => path.dirname(file)),
    ]);
    const signal = AbortSignal.timeout(CONSUMER_SCAN_TIMEOUT_MS);
    const policy = await readReferencePolicy(input.consumerRoot);
    const excluded = policy.excludedPaths.map((pattern) => new Bun.Glob(pattern));
    const references: StaleReference[] = [];
    const historicalReferences: HistoricalReference[] = [];
    for await (const candidates of readInParallel(
      consumerFiles(input.consumerRoot, skipped, { signal, execute }),
      (file) => readCandidate(file, reader),
      signal,
    )) {
      for (const [file, contents] of candidates) {
        const relative = path.relative(input.consumerRoot, file).replaceAll('\\', '/');
        if (contents === null) continue;
        const purpose = historicalReferencePurpose({
          file: relative,
          contents,
          declarations: policy.declarations,
        });
        if (!purpose && excluded.some((glob) => glob.match(relative))) continue;
        const lines = contents.split('\n');
        lines.forEach((line, index) => {
          for (const [name, kind] of needles) {
            if (!line.includes(name)) continue;
            const reference = { file: relative, line: index + 1, name, kind };
            if (purpose) historicalReferences.push({ ...reference, ...purpose });
            else references.push(reference);
          }
        });
      }
    }
    const byLocation = (left: StaleReference, right: StaleReference) =>
      left.file.localeCompare(right.file) || left.line - right.line;
    return {
      staleReferences: references.sort(byLocation),
      historicalReferences: historicalReferences.sort(byLocation),
    };
  };
}

/** How many candidates are read at once: reading, not listing, is the cost of a large tree. */
const READ_CONCURRENCY = 32;

/** Read the candidates a bounded number at a time, each batch in the order it was listed. */
async function* readInParallel(
  files: AsyncIterable<string>,
  read: (file: string) => Promise<string | null>,
  signal: AbortSignal,
): AsyncGenerator<Array<[string, string | null]>> {
  let batch: string[] = [];
  const settle = async () =>
    Promise.all(
      batch.map(
        async (file): Promise<[string, string | null]> => [file, await read(file)],
      ),
    );
  for await (const file of files) {
    signal.throwIfAborted();
    batch.push(file);
    if (batch.length < READ_CONCURRENCY) continue;
    yield await settle();
    batch = [];
  }
  signal.throwIfAborted();
  if (batch.length > 0) yield await settle();
}

export const scanConsumerReferences = createConsumerReferenceScanner();

/** The existing active-pin view uses the same scanner as the structured update report. */
export function createStaleVersionReferenceFinder(
  reader = candidateReader,
  execute?: typeof runFiniteCommand,
) {
  const scan = createConsumerReferenceScanner(reader, execute);
  return async (input: ReferenceScanInput) => (await scan(input)).staleReferences;
}
export const findStaleVersionReferences = createStaleVersionReferenceFinder();
