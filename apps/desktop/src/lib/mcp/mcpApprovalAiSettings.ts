export interface McpApprovalAiSettings {
  configId: string;
  modelId: string;
  autoGenerate: boolean;
}

export function normalizeMcpApprovalAiSettings(value?: Partial<McpApprovalAiSettings> | null): McpApprovalAiSettings {
  const configId = typeof value?.configId === "string" ? value.configId.trim() : "";
  const modelId = typeof value?.modelId === "string" ? value.modelId.trim() : "";
  return {
    configId,
    modelId,
    autoGenerate: !!configId && !!modelId && value?.autoGenerate === true,
  };
}
