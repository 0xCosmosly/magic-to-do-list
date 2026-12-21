export function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message
    .replace(/^Request failed:\s*/, "")
    .replace(/\s*requestType=.*$/, "")
    .trim();
}

export function addTodoErrorMessage(error: unknown): string {
  const message = errorMessage(error);
  return /^couldn't add todo/i.test(message) ? message : `Couldn't add todo: ${message}`;
}
