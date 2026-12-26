/** An answer other than a success, thrown from anywhere in a route. */
export class HttpError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 422 | 429 | 502,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
