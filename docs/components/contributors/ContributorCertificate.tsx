import type { ContributorActivity } from "@/lib/contributorActivity";
import type { DocsLang } from "@/lib/i18n";
import styles from "./ContributorCertificate.module.css";

const brand = {
  name: "DBX",
  logo: "/logo-64.png",
  repository: "github.com/t8y2/dbx",
} as const;

const copy = {
  en: {
    title: "Open-source contributor certificate",
    contributor: "Open-source contributor",
    sample: "Certificate sample",
    thanks: "Thank you for helping build better database tools.",
    merged: (count: number) => count === 1 ? "merged PR" : "merged PRs",
    commits: (count: number) => count === 1 ? "commit" : "commits",
  },
  cn: {
    title: "开源贡献者证书",
    contributor: "开源贡献者",
    sample: "证书样张",
    thanks: "感谢你帮助构建更好的数据库工具。",
    merged: () => "个已合并 PR",
    commits: () => "次提交",
  },
} as const;

const palette = { paper: "#f5ecda", ink: "#3d382c", muted: "#65563e", line: "#ab986e", avatar: "#e6dac1" };

function initials(login: string) {
  return login.slice(0, 2).toUpperCase();
}

function metrics(contributor: ContributorActivity, lang: DocsLang) {
  const text = copy[lang];
  const numbers = new Intl.NumberFormat(lang === "cn" ? "zh-CN" : "en-US");
  return [
    { value: numbers.format(contributor.mergedPullRequests), label: text.merged(contributor.mergedPullRequests) },
    { value: numbers.format(contributor.commits), label: text.commits(contributor.commits) },
  ];
}

export function certificateDate() {
  return new Date().toISOString().slice(0, 10).replaceAll("-", ".");
}

export function ContributorCertificate({
  contributor,
  lang,
  sample,
  compact = false,
  date,
}: {
  contributor: ContributorActivity;
  lang: DocsLang;
  sample: boolean;
  compact?: boolean;
  date?: string;
}) {
  const text = copy[lang];

  return (
    <div className={compact ? styles.compact : styles.certificate}>
      <div className={styles.paper}>
        {compact ? null : (
          <div className={styles.header}>
            <div className={styles.brand}>
              <img src={brand.logo} alt="" width={30} height={30} />
              {brand.name}
            </div>
            {sample ? <span>{text.sample}</span> : null}
          </div>
        )}
        <div className={styles.recipient}>
          <div className={styles.avatar} aria-hidden="true">
            <span>{initials(contributor.login)}</span>
            {contributor.avatarUrl ? (
              <img src={contributor.avatarUrl} alt="" width={70} height={70} onError={(event) => { event.currentTarget.hidden = true; }} />
            ) : null}
          </div>
          <p>{compact ? text.contributor : text.title}</p>
          <strong>@{contributor.login}</strong>
          <p>{compact ? (sample ? text.sample : brand.name) : text.thanks}</p>
        </div>
        {compact ? null : (
          <>
            <dl className={styles.metrics}>
              {metrics(contributor, lang).map(({ value, label }) => (
                <div key={label}><dt>{label}</dt><dd>{value}</dd></div>
              ))}
            </dl>
            <div className={styles.footer}><span>{brand.repository}</span>{date ? <time dateTime={date.replaceAll(".", "-")}>{date}</time> : null}</div>
          </>
        )}
      </div>
    </div>
  );
}

function loadImage(source: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const image = new Image();
    image.crossOrigin = "anonymous";
    image.onload = () => resolve(image);
    image.onerror = () => resolve(null);
    image.src = source;
  });
}

function renderCertificate(
  contributor: ContributorActivity,
  lang: DocsLang,
  logo: HTMLImageElement | null,
  avatar: HTMLImageElement | null,
  date: string,
) {
  const canvas = document.createElement("canvas");
  canvas.width = 1800;
  canvas.height = 1060;
  const context = canvas.getContext("2d");
  if (!context) return undefined;
  const text = copy[lang];

  context.fillStyle = palette.paper;
  context.fillRect(0, 0, 1800, 1060);
  context.strokeStyle = palette.line;
  context.lineWidth = 2;
  context.strokeRect(36, 36, 1728, 988);
  if (logo) context.drawImage(logo, 103, 85, 66, 66);
  context.fillStyle = palette.ink;
  context.textBaseline = "middle";
  context.font = "700 38px sans-serif";
  context.fillText(brand.name, logo ? 190 : 104, 120);

  context.beginPath();
  context.arc(900, 290, 82, 0, Math.PI * 2);
  context.stroke();
  context.save();
  context.beginPath();
  context.arc(900, 290, 74, 0, Math.PI * 2);
  context.clip();
  context.textAlign = "center";
  if (avatar) {
    const size = Math.min(avatar.naturalWidth, avatar.naturalHeight);
    context.drawImage(avatar, (avatar.naturalWidth - size) / 2, (avatar.naturalHeight - size) / 2, size, size, 826, 216, 148, 148);
  } else {
    context.fillStyle = palette.avatar;
    context.fillRect(826, 216, 148, 148);
    context.font = "600 56px Georgia, serif";
    context.fillStyle = palette.ink;
    context.fillText(initials(contributor.login), 900, 290);
  }
  context.restore();

  context.textAlign = "center";
  context.fillStyle = palette.muted;
  context.font = "500 29px sans-serif";
  context.fillText(text.title, 900, 422, 1500);
  context.font = "700 112px Georgia, serif";
  context.fillStyle = palette.ink;
  context.fillText("@" + contributor.login, 900, 528, 1500);
  context.fillStyle = palette.muted;
  context.font = "500 30px sans-serif";
  context.fillText(text.thanks, 900, 642, 1500);

  for (const y of [728, 862]) {
    context.beginPath();
    context.moveTo(102, y);
    context.lineTo(1698, y);
    context.stroke();
  }
  metrics(contributor, lang).forEach(({ value, label }, index) => {
    const x = index === 0 ? 680 : 1120;
    context.fillStyle = palette.ink;
    context.font = "700 31px sans-serif";
    const valueWidth = context.measureText(value).width;
    context.font = "500 27px sans-serif";
    const left = x - (valueWidth + 12 + context.measureText(label).width) / 2;
    context.textAlign = "left";
    context.fillStyle = palette.muted;
    context.fillText(label, left + valueWidth + 12, 796);
    context.font = "700 31px sans-serif";
    context.fillStyle = palette.ink;
    context.fillText(value, left, 796);
  });
  context.font = "500 24px sans-serif";
  context.fillStyle = palette.muted;
  context.textAlign = "left";
  context.fillText(brand.repository, 103, 946);
  context.textAlign = "right";
  context.fillText(date, 1698, 946);

  return canvas.toDataURL("image/png");
}

export async function downloadContributorCertificate(contributor: ContributorActivity, lang: DocsLang, date: string) {
  const [logo, avatar] = await Promise.all([
    loadImage(brand.logo),
    loadImage("/api/contributor-avatar?login=" + encodeURIComponent(contributor.login)),
  ]);
  let href: string | undefined;
  try {
    href = renderCertificate(contributor, lang, logo, avatar, date);
  } catch {
    // Create a fresh canvas if the remote avatar cannot be exported.
    href = renderCertificate(contributor, lang, logo, null, date);
  }
  if (!href) return;

  const link = document.createElement("a");
  link.download = "dbx-contributor-" + contributor.login + ".png";
  link.href = href;
  link.click();
}
