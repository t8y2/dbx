import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import type { QueryTab } from "@/types/database";

type TransferRequest = { action: "begin"; target?: string; tabIds: string[]; transactionTabIds: string[] } | { action: "claim"; tabIds: string[] } | { action: "isClaimed" | "cancelOrResolve" | "finish" };

async function requestTransferDecision(transferId: string, request: TransferRequest): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  const { invoke } = await import("@tauri-apps/api/core");
  // All decisions are idempotent until their recipient confirms receipt.
  for (let attempt = 0; ; attempt++) {
    try {
      return await invoke<boolean>("advance_tab_window_transfer", { transferId, request });
    } catch (error) {
      if (attempt === 2) throw error;
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
    }
  }
}

export function beginTabWindowOwnershipTransfer(transferId: string, tabs: readonly Pick<QueryTab, "id" | "txnSessionId" | "autoCommitOpenTransaction">[], target?: string): Promise<boolean> {
  const tabIds = tabs.map((tab) => tab.id);
  const transactionTabIds = tabs.filter((tab) => tab.txnSessionId || tab.autoCommitOpenTransaction).map((tab) => tab.id);
  return requestTransferDecision(transferId, { action: "begin", target, tabIds, transactionTabIds });
}

export function resolveTabWindowOwnershipTransfer(transferId: string): Promise<boolean> {
  return requestTransferDecision(transferId, { action: "cancelOrResolve" });
}

export async function claimTabWindowOwnership(transferId: string, tabIds: string[]): Promise<boolean> {
  const claimed = await requestTransferDecision(transferId, { action: "claim", tabIds });
  if (claimed) void finishTabWindowOwnershipTransfer(transferId);
  return claimed;
}

export async function waitForTabWindowOwnershipClaim(transferId: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await requestTransferDecision(transferId, { action: "isClaimed" })) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
}

export async function finishTabWindowOwnershipTransfer(transferId: string): Promise<void> {
  await requestTransferDecision(transferId, { action: "finish" }).catch((error) => console.warn("[DBX][workspace:ownership-finish-error]", error));
}

export type TabWindowTransactionState = "idle" | "inFlight" | "open";

export async function restoreTabWindowOwnership(tabIds: string[], recoverFrom?: string): Promise<{ blocked: string[]; guarded: string[]; inFlight: string[]; owned: string[] }> {
  if (!isTauriRuntime() || !tabIds.length) return { blocked: [], guarded: [], inFlight: [], owned: [] };
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke("restore_tab_window_ownership", { tabIds, recoverFrom });
}

export async function reportTabWindowTransactionState(tabId: string, transaction: TabWindowTransactionState): Promise<TabWindowTransactionState> {
  if (!isTauriRuntime()) return "idle";
  const { invoke } = await import("@tauri-apps/api/core");
  const previous = await invoke<TabWindowTransactionState | null>("report_tab_window_transaction_state", { tabId, transaction });
  if (previous === null) throw new Error("Could not confirm transaction ownership for this tab.");
  return previous;
}
