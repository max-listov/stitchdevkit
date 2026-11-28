/**
 * Example: inspecting shared node run queue, named runs, progress and stand memory pauses.
 * Run: `bun examples/run-admission.ts`
 */
import {
  readNodeMemoryPauses,
  readNodeNamedRuns,
  readNodeQueue,
  readNodeRunProgress,
} from 'stitchdevkit/release/run-observation';

const [queue, namedRuns, progress, memoryPauses] = await Promise.all([
  readNodeQueue(),
  readNodeNamedRuns(),
  readNodeRunProgress(),
  readNodeMemoryPauses(),
]);

console.log(
  JSON.stringify(
    {
      queueStatus: queue.status,
      namedRunsStatus: namedRuns.status,
      progressStatus: progress.status,
      memoryPausesStatus: memoryPauses.status,
    },
    null,
    2,
  ),
);
