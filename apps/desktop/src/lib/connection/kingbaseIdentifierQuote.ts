type QuoteStyle = "auto" | "double" | "backtick";

const parameter = /^\s*dbxIdentifierQuote\s*=/i;

export function kingbaseIdentifierQuoteStyle(params?: string): QuoteStyle {
  const pair = params
    ?.replace(/^\?/, "")
    .split(/[&;]/)
    .find((part) => parameter.test(part));
  const value = pair?.replace(parameter, "").trim().toLowerCase();
  return value === "double" || value === "backtick" ? value : "auto";
}

export function withKingbaseIdentifierQuoteStyle(params: string | undefined, style: QuoteStyle): string {
  // Keep unrelated URL parameters and their escaping intact.
  const raw = params ?? "";
  const separator = raw.includes(";") && !raw.includes("&") ? ";" : "&";
  const parts = raw
    .replace(/^\?/, "")
    .split(/[&;]/)
    .filter((part) => part && !parameter.test(part));
  if (style !== "auto") parts.push("dbxIdentifierQuote=" + style);
  return (parts.length && raw.startsWith("?") ? "?" : "") + parts.join(separator);
}
