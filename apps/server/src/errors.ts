export class HttpError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    /** Machine-readable context the site and MCP return in error.details. */
    public details?: unknown,
  ) {
    super(message);
  }
}
export function invariant(
  condition: unknown,
  status: number,
  code: string,
  message: string,
): asserts condition {
  if (!condition) throw new HttpError(status, code, message);
}
