/** Verification failed for a reason in the credential itself (not an outage). `code` is safe to log. */
export class CredentialError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'CredentialError';
  }
}
