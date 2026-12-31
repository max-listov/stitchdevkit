import { CodedError } from '../../src/coded-error.ts';

/** Refusal thrown when `devkit doc attach` or document media inspection receives invalid inputs. */
export class DocumentMediaError extends CodedError<string> {
  constructor(code: string, message: string) {
    super(code, message);
    this.name = 'DocumentMediaError';
  }
}
