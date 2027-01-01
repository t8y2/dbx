/** Compare decimal text without rounding the significant digits through JavaScript numbers. */
export function canonicalDecimal(value: string | number): string | undefined {
  const text = typeof value === "number" ? (Number.isFinite(value) ? String(value) : "") : value.trim();
  const match = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!match) return undefined;
  const integerDigits = match[2] ?? "";
  const fractionalDigits = match[3] ?? match[4] ?? "";
  let digits = `${integerDigits}${fractionalDigits}`;
  const firstNonZero = digits.search(/[1-9]/);
  if (firstNonZero < 0) return "0";
  digits = digits.slice(firstNonZero).replace(/0+$/, "");
  const decimalPosition = BigInt(integerDigits.length - firstNonZero - digits.length) + BigInt(match[5] ?? "0");
  return `${match[1] === "-" ? "-" : ""}${digits}e${decimalPosition}`;
}
