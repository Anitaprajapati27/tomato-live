export class AppError extends Error {
  constructor(
    public statusCode: number,
    public code: string,
    message: string,
    public details?: unknown
  ) { super(message); }
}

export const Errors = {
 validation: (m: string, d?: unknown) => new AppError(400, "VALIDATION_ERROR", m, d),
  unprocessable: (code: string, m: string, d?: unknown) => new AppError(422, code, m, d),
  badRequest: (m: string, d?: unknown) => new AppError(400, "BAD_REQUEST", m, d),
  unauthorized: (m = "Authentication required") => new AppError(401, "UNAUTHORIZED", m),
  forbidden: (m = "Insufficient permissions") => new AppError(403, "FORBIDDEN", m),
  notFound: (what: string) => new AppError(404, "NOT_FOUND", `${what} not found`),
  conflict: (code: string, m: string, d?: unknown) => new AppError(409, code, m, d),
};