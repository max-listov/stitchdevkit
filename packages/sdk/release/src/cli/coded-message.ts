/** A refusal by its code and its reason. Some errors begin their message with the code, and it is said once. */
export const codedMessage = ({ code, message }: { code: string; message: string }) =>
  message === code || message.startsWith(`${code}: `) ? message : `${code}: ${message}`;
