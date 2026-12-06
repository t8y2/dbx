import type { PlDebugCompilePreview, PlDebugCompileReceipt } from "@/lib/debug/plDebugProtocol";

export function hasDebugCompilationObservation(preview: PlDebugCompilePreview): boolean {
  return (
    preview.canCompile &&
    preview.state === "available" &&
    Array.isArray(preview.sources) &&
    preview.sources.length > 0 &&
    Array.isArray(preview.signatures) &&
    preview.signatures.length > 0 &&
    preview.sources.every((source) => source.state === "candidate" && source.status === "VALID" && typeof source.objectId === "string" && !!source.objectId && typeof source.lastDdl === "string" && !!source.lastDdl && Array.isArray(source.lines) && !!source.lines.length)
  );
}

export function confirmedDebugCompilation(receipt: PlDebugCompileReceipt, before: PlDebugCompilePreview, after: PlDebugCompilePreview): boolean {
  const readback = receipt.result?.readback as Record<string, unknown> | undefined;
  if (
    !receipt.dispatched ||
    !receipt.finished ||
    receipt.releaseState !== "released" ||
    receipt.ddlState !== "executed" ||
    receipt.error ||
    receipt.cleanupError ||
    !readback ||
    readback.status !== "VALID" ||
    readback.connectionUnsafe ||
    readback.diagnosticsError ||
    readback.diagnosticsComplete !== true ||
    !Array.isArray(readback.diagnostics) ||
    readback.diagnostics.some((row) => !row || typeof row.attribute !== "string" || row.attribute.toUpperCase() === "ERROR") ||
    !hasDebugCompilationObservation(after) ||
    receipt.target?.schema !== before.schema ||
    receipt.target.objectName !== before.objectName ||
    receipt.target.objectType !== before.objectType ||
    before.schema !== after.schema ||
    before.objectName !== after.objectName ||
    before.objectType !== after.objectType ||
    !Array.isArray(before.sources)
  )
    return false;
  const compiled = after.sources.find((source) => source.owner === after.schema && source.name === after.objectName && source.objectType === after.objectType);
  if (!compiled || readback.objectId !== compiled.objectId) return false;
  const definitions = (sources: PlDebugCompilePreview["sources"]) => sources.map(({ status: _status, lastDdl: _lastDdl, ...source }) => source);
  return JSON.stringify(definitions(before.sources)) === JSON.stringify(definitions(after.sources)) && JSON.stringify(before.signatures) === JSON.stringify(after.signatures);
}
