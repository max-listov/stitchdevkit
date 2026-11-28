/**
 * Why the node refuses to record a new epoch: the serving release is not the one the open
 * was prepared against, or a release or maintenance run owns the deployment. The code is
 * the `node-epoch-refusal/v1` code as it travels.
 */
type OpenRefusalCode = 'epoch-serving-release-changed' | 'epoch-open-deploy-lock-held';

export class EpochOpenRefusal extends Error {
  readonly code: OpenRefusalCode;
  constructor(code: OpenRefusalCode, detail: string) {
    super(detail);
    this.name = 'EpochOpenRefusal';
    this.code = code;
  }
}
