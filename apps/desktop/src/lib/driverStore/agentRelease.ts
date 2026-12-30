export function normalizedAgentRelease(text: string): string | undefined {
  const value = text.trim().replace(/^agents-v/, "");
  return value.length <= 32 && /^\d+\.\d+\.\d+$/.test(value) ? value : undefined;
}
