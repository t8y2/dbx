import type { PlDebugParam } from "@/lib/backend/pl-debug-tauri";
import type { PlDebugArgument, PlDebugParameterDefinition, PlDebugTargetSignature } from "@/lib/debug/plDebugProtocol";
import { canonicalPlDebugScalarType, compositeArgumentShape, compositeInputComplete, compositeNode, emptyCompositeValue, type CompositeRoot, type CompositeShape } from "@/lib/debug/plDebugComposite";

export function parameterInputShape(signature: PlDebugTargetSignature | undefined, argument: PlDebugArgument | undefined): CompositeShape | undefined {
  const shape = compositeArgumentShape(signature, argument);
  const node = signature && shape ? compositeNode(signature, shape) : undefined;
  const base = node?.attributes[0];
  if (
    signature?.signatureVersion === 2 &&
    signature.metadataPreparation === "type_only" &&
    argument &&
    canonicalPlDebugScalarType(argument.type) === "TIMESTAMP WITH TIME ZONE" &&
    node?.reference.packageName &&
    argument.typeName === node.reference.packageName &&
    argument.typeSubname === node.reference.typeName &&
    node.definition.TYPECODE === "SUBTYPE" &&
    node.definition.ATTRIBUTES === "0" &&
    node.attributes.length === 1 &&
    node.collections.length === 0 &&
    base?.ATTR_NO === "0" &&
    base.ATTR_NAME === "NULL" &&
    base.ATTR_TYPE_MOD == null &&
    base.ATTR_TYPE_OWNER == null &&
    base.ATTR_TYPE_PACKAGE == null &&
    /^[0-9]$/.test(base.SCALE ?? "") &&
    base.ATTR_TYPE_NAME === `TIMESTAMP(${base.SCALE}) WITH TIME ZONE`
  ) {
    return { type: "TIMESTAMP WITH TIME ZONE" };
  }
  return shape;
}

export function parameterDraft(param: PlDebugParameterDefinition, signature: PlDebugTargetSignature, source: "execute" | "debug" = "execute"): PlDebugParam {
  const draft: PlDebugParam = { name: param.name ?? "", mode: param.mode, type: param.type, value: null };
  if (param.mode === "OUT") return draft;

  // A plain input starts as SQL NULL in the runner. The debugger starts with an editable value.
  const editable = source === "debug" || !!(param.typeOwner && param.typeName);
  draft.inputState = editable ? "value" : "null";
  if (editable) draft.value = source === "debug" && param.type === "PL/SQL BOOLEAN" ? "false" : "";

  const shape = parameterInputShape(signature, param);
  if (shape && compositeNode(signature, shape)) {
    draft.inputState = "value";
    draft.value = null;
    draft.typedValue = emptyCompositeValue(signature, shape) as CompositeRoot;
  }
  const type = canonicalPlDebugScalarType(param.type);
  if (type === "TIMESTAMP WITH TIME ZONE") draft.typedValue = { kind: "timestamp_tz", value: { local: "", offset: "+00:00", region: null } };
  if (type === "TIMESTAMP WITH LOCAL TIME ZONE") draft.typedValue = { kind: "timestamp_ltz", value: { instant: "" } };
  if (param.defaulted === "Y") {
    draft.inputState = "default";
    if (source === "execute") draft.value = param.defaultExpression ?? null;
  }
  return draft;
}

export function routineInputComplete(param: PlDebugParam, signature: PlDebugTargetSignature, argument: PlDebugArgument | undefined): boolean {
  if (param.mode === "OUT" || param.inputState !== "value") return true;
  const type = canonicalPlDebugScalarType(param.type);
  if (type === "BINARY_FLOAT") return /^[0-9a-fA-F]{8}$/.test(param.value ?? "");
  if (type === "BINARY_DOUBLE") return /^[0-9a-fA-F]{16}$/.test(param.value ?? "");
  const shape = parameterInputShape(signature, argument);
  if (!shape && type !== "TIMESTAMP WITH TIME ZONE" && type !== "TIMESTAMP WITH LOCAL TIME ZONE") return true;
  return !!param.typedValue && compositeInputComplete(signature, shape ?? { type }, param.typedValue);
}

/** Drivers omit default-state arguments from the call and let the database evaluate them. */
export function encodeRoutineParameters(params: PlDebugParam[], typed: boolean): PlDebugParam[] {
  return params.map((param) => {
    if (param.mode === "OUT" || param.inputState !== "value") {
      const value = { ...param, value: null };
      delete value.typedValue;
      return value;
    }
    if (typed) {
      if (param.typedValue?.kind === "record" || param.typedValue?.kind === "collection" || param.typedValue?.kind === "object") return { ...param, value: null };
      if (param.type === "PL/SQL BOOLEAN") return { ...param, value: null, typedValue: { kind: "boolean" as const, value: param.value === "true" } };
      if (param.type === "DATE") return { ...param, value: null, typedValue: { kind: "date" as const, value: param.value ?? "" } };
      if (param.type === "TIMESTAMP") return { ...param, value: null, typedValue: { kind: "timestamp" as const, value: param.value ?? "" } };
      if (param.type === "CLOB") return { ...param, value: null, typedValue: { kind: "clob" as const, value: param.value ?? "" } };
      if (param.type === "NCLOB") return { ...param, value: null, typedValue: { kind: "nclob" as const, value: param.value ?? "" } };
      if (param.type === "BINARY_FLOAT") return { ...param, value: null, typedValue: { kind: "binary_float" as const, value: param.value ?? "" } };
      if (param.type === "BINARY_DOUBLE") return { ...param, value: null, typedValue: { kind: "binary_double" as const, value: param.value ?? "" } };
      if (param.type === "NCHAR" || param.type === "NVARCHAR2" || param.type === "INTERVAL YEAR TO MONTH" || param.type === "INTERVAL DAY TO SECOND") return { ...param, value: null, typedValue: { kind: "text" as const, value: param.value ?? "" } };
      if (param.type === "BLOB") return { ...param, value: null, typedValue: { kind: "blob" as const, value: { encoding: "base64" as const, data: param.value ?? "" } } };
      if (param.type === "RAW") return { ...param, value: null, typedValue: { kind: "raw" as const, value: { encoding: "base64" as const, data: param.value ?? "" } } };
      if (canonicalPlDebugScalarType(param.type) === "TIMESTAMP WITH TIME ZONE" || canonicalPlDebugScalarType(param.type) === "TIMESTAMP WITH LOCAL TIME ZONE") return { ...param, value: null };
    }
    return { ...param };
  });
}
