import type { AutoConnectAfterCreateMode } from "@/stores/settingsStore";

export interface AutoConnectAfterCreateContext {
  /** 本次保存是否为新建连接；编辑已有连接永远不自动连接。 */
  isNew: boolean;
  /** 新建的连接是否来自 `dbx://connection/new` 深链（外部唤起或在弹窗内粘贴的连接链接）。 */
  fromDeepLink: boolean;
}

/**
 * 新建连接保存后是否立即发起连接。
 *
 * `deepLink` 只覆盖深链创建的连接：堡垒机下发的一次性凭据通常有时效，
 * 需要在时限内连上，过了时限连接就会失效。
 *
 * 本函数只决定「保存之后是否连接」，不决定深链能否跳过确认弹窗。
 * 是否跳过确认由 `deepLinkConnectionConfirmMode` 独立控制：外部链接直接创建/覆盖连接
 * 与保存后自动连接是两个不同的决定，不能因为开启了自动连接就绕过用户的确认偏好。
 *
 * 老配置文件（以及只提供部分字段的调用方）缺该字段时回落到 `all`，
 * 保持「保存并连接」的历史行为。
 */
export function shouldAutoConnectAfterCreate(mode: AutoConnectAfterCreateMode | undefined, context: AutoConnectAfterCreateContext): boolean {
  if (!context.isNew || mode === "off") return false;
  if (mode === "deepLink") return context.fromDeepLink;
  return true;
}
