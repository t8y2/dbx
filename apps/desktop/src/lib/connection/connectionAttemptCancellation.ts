export const CONNECTION_ATTEMPT_CANCELLED_MESSAGE = "Connection attempt was cancelled";

export function isCancelledConnectionAttempt(error: unknown): boolean {
  const message = error && typeof error === "object" && "message" in error ? error.message : error;
  return typeof message === "string" && message.includes(CONNECTION_ATTEMPT_CANCELLED_MESSAGE);
}
