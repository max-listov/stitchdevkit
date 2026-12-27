import { CodedError } from '../../../src/coded-error.ts';

export type ServingCompositionRefusalCode =
  | 'serving-composition-changed'
  | 'serving-composition-unsettled'
  | 'serving-composition-invalid'
  | 'serving-composition-environment-unreadable'
  | 'serving-verification-missing'
  | 'serving-verification-invalid'
  | 'serving-verification-mismatch'
  | 'candidate-composition-mismatch';

export class ServingCompositionRefusal extends CodedError<ServingCompositionRefusalCode> {
  constructor(
    code: ServingCompositionRefusalCode,
    detail: string,
    options?: ErrorOptions,
  ) {
    super(code, `${code}: ${detail}`, options);
  }
}
