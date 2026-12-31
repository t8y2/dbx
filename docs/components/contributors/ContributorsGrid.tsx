import type { Ref } from "react";
import { contributorAvatarUrl, type RankedContributor } from "@/lib/contributors";
import type { DocsLang } from "@/lib/i18n";
import styles from "./ContributorsGrid.module.css";

export function ContributorsGrid({
  contributors,
  lang,
  id,
  listRef,
}: {
  contributors: readonly RankedContributor[];
  lang: DocsLang;
  id?: string;
  listRef?: Ref<HTMLOListElement>;
}) {
  const numbers = new Intl.NumberFormat(lang === "cn" ? "zh-CN" : "en-US");

  return (
    <ol id={id} ref={listRef} className={styles.grid} role="list">
      {contributors.map(({ contributor, position }) => {
        const { login, avatarUrl, profileUrl, commits, mergedPullRequests } = contributor;
        return (
          <li key={login} value={position}>
            <a href={profileUrl} target="_blank" rel="noopener noreferrer" className={styles.entry}>
              <span className={styles.position} aria-hidden="true">{String(position).padStart(2, "0")}</span>
              <img src={contributorAvatarUrl(avatarUrl, 96)} alt="" width={40} height={40} loading="lazy" decoding="async" />
              <span className={styles.identity}>
                <strong>{login}</strong>
                <small>{lang === "cn"
                  ? "合并 " + numbers.format(mergedPullRequests) + " 个 PR"
                  : numbers.format(mergedPullRequests) + (mergedPullRequests === 1 ? " merged PR" : " merged PRs")}</small>
              </span>
              <span className={styles.commits}>
                <strong>{numbers.format(commits)}</strong>
                <small>{lang === "cn" ? "次提交" : commits === 1 ? "commit" : "commits"}</small>
              </span>
            </a>
          </li>
        );
      })}
    </ol>
  );
}
