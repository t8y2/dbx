export function formatStarCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) {
    return "0";
  }

  if (count >= 1000) {
    // 和 GitHub 星标徽章风格一致：保留一位小数并去掉多余的 .0，32529 → "32.5K+"。
    return `${(count / 1000).toFixed(1).replace(/\.0$/, "")}K+`;
  }

  return `${Math.floor(count)}+`;
}
