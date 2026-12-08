/**
 * Rejects object keys that a storage SDK could resolve outside the configured
 * container or bucket.
 *
 * The Azure SDK builds blob URLs with the WHATWG URL parser, which collapses
 * `.` and `..` path segments: with container `uploads`, the key
 * `../private/secret.txt` addresses the blob `secret.txt` in container
 * `private`. A key built from user input (`${userId}/${filename}`) could then
 * read, overwrite, delete or sign URLs for any blob in the storage account.
 */
export const assertSafeObjectKey = (key: string): void => {
  if (typeof key !== 'string' || key.length === 0) {
    throw new InvalidObjectKeyError(key, 'must be a non-empty string');
  }
  if (key.startsWith('/')) {
    throw new InvalidObjectKeyError(key, 'must not start with "/"');
  }
  if (key.includes('\\')) {
    throw new InvalidObjectKeyError(key, 'must not contain "\\"');
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(key)) {
    throw new InvalidObjectKeyError(key, 'must not contain control characters');
  }
  if (key.split('/').some((segment) => segment === '.' || segment === '..')) {
    throw new InvalidObjectKeyError(key, 'must not contain "." or ".." path segments');
  }
};

export class InvalidObjectKeyError extends Error {
  constructor(
    readonly key: unknown,
    reason: string,
  ) {
    super(`Invalid storage object key ${JSON.stringify(key)}: ${reason}.`);
    this.name = 'InvalidObjectKeyError';
  }
}
