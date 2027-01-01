export function dateTableGroupName(name: string): string | undefined {
  const match = /^(.+)_(\d{4})(\d{2})(\d{2})?$/.exec(name);
  if (!match || match[2] === "0000") return;
  const month = Number(match[3]);
  const day = Number(match[4] ?? 1);
  if (month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(Number(match[2]), month, 0)).getUTCDate()) return;
  return match[1] + (match[4] ? "_yyyymmdd" : "_yyyymm");
}
