import { FENCE } from './backlog-contract-corpus.ts';
import { stagePathsInProse } from './backlog-contract-references.ts';
import type { FileScan } from './backlog-file-scan.ts';
import { BacklogStageSchema } from './backlog-reference.ts';
import { RAW_ARTIFACT_DIRECTORY } from './registered-raw-artifact-contract.ts';

type ProsePath = ReturnType<typeof stagePathsInProse>[number];

/**
 * Three states, not two, and the middle one is the worst: the file
 * is not where the path says, so the path is dead, while the name
 * still resolves and the whole thing reads as alive. A stage-only
 * reading answers where the target *was*.
 */
function countClosedProse(scan: FileScan, prose: ProsePath): void {
  const { unexamined } = scan;
  /* Parsed, not asserted: the stage in a path is data like any other. */
  const named = BacklogStageSchema.safeParse(
    /(?:^|\/)(inbox|planned|in-progress|icebox|done)\//.exec(prose.token)?.[1],
  );
  const name = prose.token.split('/').pop() ?? prose.token;
  const actual = scan.tasks.get(name);
  if (!actual) {
    /*
     * A pattern was never a task. Counted apart from a lost one so a
     * reader is not sent looking for a file that never existed — a
     * consumer's single unexamined path was `inbox/2026-06-02-*.md`.
     */
    if (name.includes('*')) unexamined.patterns += 1;
    else unexamined.dead += 1;
    return;
  }
  if (named.success && !actual.includes(named.data)) {
    unexamined.rotted += 1;
  } else if (named.success && named.data !== 'done') {
    unexamined.moving += 1;
  }
}

/**
 * Prose is read where it can still be corrected. A stage path inside
 * `done/` was true when it was written and the file is immutable, so
 * reporting it produces a finding nobody may act on — seventy-nine of
 * them in this project alone, a gate that can only be ignored. The rule
 * protects live references; a closed record is history.
 */
export function inspectProse(scan: FileScan): void {
  const { lines, file } = scan;
  const prosePaths = stagePathsInProse(
    lines,
    FENCE.test(lines[0] ?? '') ? scan.frontmatter.split('\n').length + 2 : 0,
  );
  if (scan.inClosedRecord) {
    scan.unexamined.prose += prosePaths.length;
    for (const prose of prosePaths) countClosedProse(scan, prose);
    return;
  }
  const sealed = sealedRecordRoute(scan);
  for (const prose of prosePaths) {
    scan.findings.push({
      file,
      line: prose.line,
      token: prose.token,
      reason: 'stage-in-reference',
      hint: `A reference names a file, never a stage: write ${prose.token.split('/').pop()}. If the file is in another repository, the stage is not the only thing wrong — write owner/repo:${prose.token.split('/').pop()} instead. In prose this is not repaired: the sentence around it is the author's${sealed}`,
      repairable: false,
    });
  }
}

/**
 * The way out for text that is not the author's to change.
 *
 * A verbatim record is sealed by the raw artifact registry: exact bytes under a digest, kept
 * in `not settleable` and never read as prose. A blockquote seals nothing, since notes and
 * callouts are written in one, so the finding names the registry rather than the markup. The
 * place offered is one the registry accepts: `sources/` under the nearest resolved
 * documentation root holding the file, outside every backlog root. A file under a backlog root
 * is offered none, because a task, an outbox parcel or a backlog README is never a raw artifact.
 */
function sealedRecordRoute(scan: FileScan): string {
  if (scan.location.kind !== 'outside') return '';
  const root = scan.documentationRoots
    .filter(
      (candidate) =>
        scan.file.startsWith(`${candidate}/`) &&
        !scan.backlogRoots.some((backlog) =>
          `${candidate}/${RAW_ARTIFACT_DIRECTORY}/`.startsWith(`${backlog}/`),
        ),
    )
    .sort((left, right) => right.length - left.length)[0];
  if (root === undefined) return '';
  return `. If this text is a verbatim record nobody may edit, seal it instead: move it unchanged to ${root}/${RAW_ARTIFACT_DIRECTORY}/<name>.md (or ${root}/${RAW_ARTIFACT_DIRECTORY}/<slug>/<name>.md), where each segment starts with a lowercase letter or a digit and continues in lowercase letters, digits and hyphens, and list that path with its exact sha256 in the registry named by rules.rawArtifactRegistry — a registered record is kept in not settleable rather than read as prose`;
}
