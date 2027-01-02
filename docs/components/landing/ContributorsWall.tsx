import Link from "next/link";
import { ContributorsGrid } from "@/components/contributors/ContributorsGrid";
import type { ContributorActivity } from "@/lib/contributorActivity";
import { rankContributors } from "@/lib/contributors";
import type { DocsLang } from "@/lib/i18n";

const LANDING_LIMIT = 12;

const WALL_TEXT: Record<DocsLang, { explore: (count: string) => string; certificate: string }> = {
  en: { explore: (count) => "View all " + count + " contributors", certificate: "Download contributor certificate" },
  cn: { explore: (count) => "查看全部 " + count + " 位贡献者", certificate: "下载贡献者证书" },
};

export function ContributorsWallContent({
  contributors,
  title,
  desc,
  lang,
}: {
  contributors: readonly ContributorActivity[];
  title: string;
  desc: string;
  lang: DocsLang;
}) {
  const ranked = rankContributors(contributors);
  if (ranked.length === 0) return null;

  const href = "/" + lang + "/contributors";
  const text = WALL_TEXT[lang];
  const count = new Intl.NumberFormat(lang === "cn" ? "zh-CN" : "en-US").format(ranked.length);

  return (
    <>
      <div className="mb-5 flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
        <div>
          <h2 className="m-0 text-[25px] font-[720] text-landing-ink">{title}</h2>
          <p className="mt-1 text-sm leading-relaxed text-landing-muted">{desc}</p>
        </div>
        <Link href={href} prefetch={false} className="inline-flex min-h-9 items-center text-sm font-semibold underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-landing-sky">
          {text.certificate}
        </Link>
      </div>
      <ContributorsGrid contributors={ranked.slice(0, LANDING_LIMIT)} lang={lang} />
      <div className="mt-5 flex justify-center">
        <Link href={href + "#contributor-directory"} prefetch={false} className="inline-flex min-h-10 items-center rounded-lg border border-landing-line bg-landing-panel px-4 text-sm font-semibold hover:border-landing-muted focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-landing-sky">
          {text.explore(count)}
        </Link>
      </div>
    </>
  );
}
