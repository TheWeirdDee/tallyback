export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly fieldErrors?: Record<string, string>,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
  }
}

export const badRequest = (message: string, fieldErrors?: Record<string, string>) =>
  new ApiError(400, "invalid_request", message, fieldErrors);
export const unauthorized = (message = "Authentication required") =>
  new ApiError(401, "unauthorized", message);
export const forbidden = (message = "Not allowed") => new ApiError(403, "forbidden", message);
export const notFound = (message = "Not found") => new ApiError(404, "not_found", message);
export const conflict = (code: string, message: string) => new ApiError(409, code, message);
export const unprocessable = (
  code: string,
  message: string,
  fieldErrors?: Record<string, string>,
) => new ApiError(422, code, message, fieldErrors);
export const tooMany = (retryAfterSeconds: number) =>
  new ApiError(429, "rate_limited", "Too many requests", undefined, retryAfterSeconds);
export const unavailable = (message: string) => new ApiError(503, "unavailable", message);
