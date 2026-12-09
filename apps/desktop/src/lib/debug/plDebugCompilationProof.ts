import type { PlDebugCompilePreview, PlDebugCompileReceipt, PlDebugTargetSignature } from "@/lib/debug/plDebugProtocol";

export function matchesFrozenDebugCompilationSource(signature: PlDebugTargetSignature, preview: PlDebugCompilePreview): boolean {
  const version = signature.targetVersion;
  const name = signature.packageName ?? signature.objectName;
  const types = signature.packageName ? ["PACKAGE", "PACKAGE BODY"] : [signature.objectType];
  if (
    signature.signatureVersion !== 2 ||
    !version ||
    (version.reference && (version.reference.owner !== signature.schema || version.reference.name !== name)) ||
    version.objects.length !== types.length ||
    preview.sources.length !== types.length ||
    !version.source.every((row) => typeof row.TYPE === "string" && types.includes(row.TYPE))
  )
    return false;
  return types.every((type) => {
    const objects = version.objects.filter((row) => row.OBJECT_TYPE === type);
    const sources = preview.sources.filter((source) => source.objectType === type);
    if (objects.length !== 1 || sources.length !== 1) return false;
    const object = objects[0]!;
    const source = sources[0]!;
    const observedLines = source.lines;
    if (
      source.state !== "candidate" ||
      source.owner !== signature.schema ||
      source.name !== name ||
      !object.OBJECT_ID ||
      source.objectId !== object.OBJECT_ID ||
      (type !== "PACKAGE BODY" && object.OBJECT_ID !== signature.objectId) ||
      object.STATUS !== "VALID" ||
      source.status !== object.STATUS ||
      (object.LAST_DDL_TIME != null && source.lastDdl !== object.LAST_DDL_TIME) ||
      !Array.isArray(observedLines)
    )
      return false;
    const lines = version.source.filter((row) => row.TYPE === type);
    if (!lines.length || !observedLines.length || !lines.every((line, index) => line.LINE === String(index + 1) && typeof line.TEXT === "string")) return false;
    if (observedLines.every((line, index) => line?.number === index + 1 && typeof line.text === "string")) {
      // The JDBC source loader splits multi-line dictionary rows into display lines.
      return lines.map((line) => line.TEXT).join("") === observedLines.map((line) => line.text).join("");
    }
    return lines.length === observedLines.length && observedLines.every((line, index) => line?.line === index + 1 && line.text === lines[index]?.TEXT);
  });
}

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
  const compiledSources = receipt.result?.postCompileSources;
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
    !Array.isArray(compiledSources) ||
    JSON.stringify(compiledSources) !== JSON.stringify(after.sources) ||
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
  const previous = before.sources.find((source) => source.owner === before.schema && source.name === before.objectName && source.objectType === before.objectType);
  if (!compiled || !previous?.lastDdl || readback.objectId !== compiled.objectId || previous.lastDdl === compiled.lastDdl) return false;
  const definitions = (sources: PlDebugCompilePreview["sources"]) => sources.map(({ status: _status, lastDdl: _lastDdl, ...source }) => source);
  return JSON.stringify(definitions(before.sources)) === JSON.stringify(definitions(after.sources)) && JSON.stringify(before.signatures) === JSON.stringify(after.signatures);
}
