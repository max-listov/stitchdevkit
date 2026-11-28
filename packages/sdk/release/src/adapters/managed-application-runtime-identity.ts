/**
 * Whether the application is the one its release declares. The declaration is the one the project
 * hands to `defineManagedApplicationRelease`; no file of it is kept in the checkout.
 */
export function assertApplicationMatchesRelease(
  application: { readonly id: string },
  declaration: { readonly applicationId: string },
): void {
  if (declaration.applicationId !== application.id) {
    throw new Error(
      `application-id-mismatch: the application is "${application.id}", its release declares "${declaration.applicationId}"`,
    );
  }
}
