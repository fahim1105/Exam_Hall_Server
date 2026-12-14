import { ZodError } from "zod";

export class AppError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

export function errorHandler(err, req, res, _next) {
  if (err instanceof ZodError) {
    return res.status(400).json({
      message: "Validation failed",
      errors: err.errors.map((e) => ({
        path: e.path.join("."),
        message: e.message,
      })),
    });
  }

  if (err?.code === 11000) {
    return res.status(409).json({
      message: "A record with this unique value already exists.",
    });
  }

  if (err?.code?.startsWith?.("auth/")) {
    return res.status(401).json({
      message: "Invalid or expired authentication token.",
    });
  }

  const statusCode = err.statusCode || 500;
  const message = statusCode >= 500 ? "Internal server error" : err.message;

  if (statusCode >= 500) {
    console.error("[Server Error]", err);
  }

  res.status(statusCode).json({ message });
}
