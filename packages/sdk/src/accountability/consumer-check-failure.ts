/**
 * A step of the consumer's declared gate ended red. It is the gate's verdict, not a defect of the
 * verifier: the step printed its own reason above, so the command says which step and exits 1,
 * with no stack and no source of the bundle that threw it.
 */
export class ConsumerCheckFailure extends Error {
  override readonly name = 'ConsumerCheckFailure';
  constructor(
    readonly step: string,
    message: string,
  ) {
    super(message);
  }
}
