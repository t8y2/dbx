import type { PlDebugParam } from "@/lib/backend/pl-debug-tauri";
import type { PlDebugArgument, PlDebugParameterDefinition, PlDebugInspectResult, PlDebugTargetSignature } from "@/lib/debug/plDebugProtocol";
import { canonicalPlDebugScalarType, compositeArgumentShape, compositeInputComplete, type CompositeValue } from "@/lib/debug/plDebugComposite";
import { encodeRoutineParameters, parameterEditorSignature, parameterInputShape } from "@/lib/debug/plDebugParameters";

export const timezoneInput = (param: PlDebugParam) => ["TIMESTAMP WITH TIME ZONE", "TIMESTAMP WITH LOCAL TIME ZONE"].includes(canonicalPlDebugScalarType(param.type));

export function isSimpleParameterInput(param: PlDebugParam, shape: ReturnType<typeof compositeArgumentShape>, definition?: PlDebugParameterDefinition) {
  return !shape && !(definition?.typeOwner && definition?.typeName) && !["PL/SQL BOOLEAN", "CLOB", "NCLOB", "BLOB", "RAW", "BINARY_FLOAT", "BINARY_DOUBLE", "TIMESTAMP WITH TIME ZONE", "TIMESTAMP WITH LOCAL TIME ZONE"].includes(canonicalPlDebugScalarType(param.type));
}
export function textInput(param: PlDebugParam, value: string) {
  param.value = value === "" ? null : value;
  param.inputState = value === "" ? "null" : "value";
}
export function editDefinedValue(param: PlDebugParam) {
  param.inputState = "value";
  param.value = null;
}
export function booleanInput(param: PlDebugParam, value: string) {
  param.value = value === "" ? null : value;
  param.inputState = value === "" ? "null" : "value";
}
export function argumentType(signature: PlDebugTargetSignature, argument: PlDebugArgument) {
  const reference = compositeArgumentShape(parameterEditorSignature(signature), argument)?.reference;
  return reference ? [reference.owner, reference.packageName, reference.typeName].filter(Boolean).join(".") : argument.type;
}
export function parameterInputComplete(param: PlDebugParam, signature: PlDebugTargetSignature | undefined, definition: PlDebugParameterDefinition | undefined) {
  if (timezoneInput(param)) {
    const inputShape = parameterInputShape(signature, definition);
    if (!inputShape && definition?.typeOwner) return false;
    const shape = inputShape ?? { type: canonicalPlDebugScalarType(param.type) };
    if (shape.reference) return false;
    if (param.mode === "OUT" || param.inputState === "default" || param.inputState === "null") return true;
    return !!signature && !!param.typedValue && compositeInputComplete(signature, shape, param.typedValue);
  }
  if (param.mode !== "OUT" && param.inputState === "value") {
    if (param.type === "BINARY_FLOAT") return /^[0-9a-fA-F]{8}$/.test(param.value ?? "");
    if (param.type === "BINARY_DOUBLE") return /^[0-9a-fA-F]{16}$/.test(param.value ?? "");
  }
  const shape = compositeArgumentShape(signature, definition);
  return !shape || param.mode === "OUT" || param.inputState === "default" || (!!signature && !!param.typedValue && (param.typedValue.kind === "record" || param.typedValue.kind === "collection" || param.typedValue.kind === "object") && compositeInputComplete(signature, shape, param.typedValue));
}
export function updateCompositeParam(param: PlDebugParam, value: CompositeValue) {
  if (value.kind === "record" || value.kind === "collection" || value.kind === "object") param.typedValue = value;
}

export function updateTimezoneParam(param: PlDebugParam, field: "local" | "offset" | "region" | "instant", value: string | number) {
  const typed = param.typedValue;
  if (typed?.kind === "timestamp_tz" && field !== "instant") {
    if (field === "region") typed.value.region = String(value) || null;
    else typed.value[field] = String(value);
  }
  if (typed?.kind === "timestamp_ltz" && field === "instant") typed.value.instant = String(value);
}

export function parameterCallPreview(
  objectType: string,
  identity: { schema?: string; packageName?: string; objectName?: string },
  params: PlDebugParam[],
  candidate: NonNullable<PlDebugInspectResult["targetPreview"]>["candidates"][number] | undefined,
  unboundParams: PlDebugParam[] | null | undefined,
) {
  const quote = (value: string) => `"${value.replaceAll('"', '""')}"`;
  const signature = candidate?.signature ?? identity;
  const name = [signature.schema, signature.packageName, signature.objectName]
    .filter((value): value is string => !!value)
    .map(quote)
    .join(".");
  const inputs = encodeRoutineParameters(params, candidate?.signature.signatureVersion === 2, candidate?.parameters);
  const args = (candidate?.parameters ?? unboundParams ?? []).flatMap((param, index) => (param.mode === "IN" && inputs[index]?.inputState === "default" ? [] : [`    ${param.name ? `${quote(param.name)} => ` : ""}:p${index + 1}`])).join(",\n");
  return `BEGIN\n  ${objectType === "FUNCTION" ? ":return_value := " : ""}${name}(${args ? `\n${args}\n  ` : ""});\nEND;`;
}
