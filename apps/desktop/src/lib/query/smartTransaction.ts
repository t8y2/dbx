import { reactive } from "vue";
import type { QueryTab } from "@/types/database";

// 智能模式只属于本次打开的查询标签。恢复和跨窗口转移沿用原来的提交偏好。
export const smartTransactionDefaults = reactive(new WeakMap<QueryTab, boolean>());

export function preferredAutoCommit(tab: QueryTab) {
  return smartTransactionDefaults.get(tab) ?? tab.autoCommit;
}
