import { AppError } from 'stitchkit/contract';
import { NodeDirectoryRefusal } from '../contract/node-directories.ts';
import { DeploymentEvidenceRefusal } from '../deployment/deployment-evidence.ts';
import { ReleaseNodeFactsRefusal } from '../deployment/node-facts.ts';

/** A refusal names the command that fixes it; the caller needs its words, not a 500. */
export function refusedByNode(error: unknown): unknown {
  if (
    !(error instanceof ReleaseNodeFactsRefusal) &&
    !(error instanceof DeploymentEvidenceRefusal) &&
    !(error instanceof NodeDirectoryRefusal)
  )
    return error;
  return new AppError(error.code, {
    status: 409,
    retryable: false,
    message: error.message,
    cause: error,
  });
}
