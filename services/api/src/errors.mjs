/** Shared HTTP error type. Handlers throw; app.mjs renders the unified
 *  {code, message, requestId, details} error body and audits the outcome. */
export class HttpError extends Error {
  constructor(status, code, message, details = undefined, headers = undefined) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
    this.headers = headers;
  }
}
