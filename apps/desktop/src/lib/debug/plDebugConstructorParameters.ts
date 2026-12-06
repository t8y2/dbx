import type { PlDebugConstructorParameterDefinition, PlDebugTargetSignature } from "./plDebugProtocol";
import { compositeChildShape, compositeNode, emptyCompositeValue, type CompositeReference, type CompositeShape, type CompositeValue } from "./plDebugComposite";
import { parameterDefaultValue } from "./plDebugParameterDefaults";

export function constructorParameterDefinition(definitions: PlDebugConstructorParameterDefinition[] | undefined, reference: CompositeReference, id: string, name: string) {
  return definitions?.find((item) => item.reference.owner === reference.owner && (item.reference.packageName ?? null) === reference.packageName && item.reference.typeName === reference.typeName && item.constructorId === id && item.name === name);
}

export function constructorNullValue(signature: PlDebugTargetSignature, shape: CompositeShape): CompositeValue {
  const value = emptyCompositeValue(signature, shape);
  // Records and associative arrays retain their existing initialization contract.
  if (value.kind === "record" || (value.kind === "collection" && compositeNode(signature, shape)?.collections[0]?.INDEX_BY)) return value;
  return { ...value, value: null };
}

export function constructorDefaultValue(signature: PlDebugTargetSignature, shape: CompositeShape, expression?: string): CompositeValue | undefined {
  if (expression === undefined) return undefined;
  const text = expression.trim();
  const empty = constructorNullValue(signature, shape);
  if (/^NULL$/i.test(text)) return empty.value === null ? empty : undefined;
  if (empty.kind === "number") {
    const number = text.match(/^([+-]?)(\d*)(?:\.(\d*))?([eE][+-]?\d+)?$/);
    if (number && (number[2] || number[3])) {
      const whole = (number[2] || "0").replace(/^0+(?=\d)/, "");
      return { kind: "number", value: `${number[1] === "-" ? "-" : ""}${whole}${number[3] ? `.${number[3]}` : ""}${number[4] ?? ""}` };
    }
  }
  if (empty.kind === "boolean" && /^(TRUE|FALSE)$/i.test(text)) return { kind: "boolean", value: /^TRUE$/i.test(text) };
  const value = parameterDefaultValue(text);
  if (["VARCHAR", "VARCHAR2", "CHAR", "NCHAR", "NVARCHAR2", "CLOB", "NCLOB"].includes(shape.type) && /^(?:N?'|N?Q')/i.test(text) && value !== text && (empty.kind === "text" || empty.kind === "clob" || empty.kind === "nclob")) {
    return { kind: empty.kind, value: value === "" ? null : value };
  }
  return undefined;
}

/** Display defaults never enter the frozen signature or the wire value envelope. */
export function encodeConstructorDefaults<T extends CompositeValue>(value: T, signature: PlDebugTargetSignature, definitions?: PlDebugConstructorParameterDefinition[]): T {
  function encode(value: CompositeValue): CompositeValue {
    if (value.kind === "record") return { ...value, value: value.value.map((field) => ({ ...field, value: encode(field.value) })) };
    if (value.kind === "collection") return { ...value, value: value.value?.map((entry) => ({ ...entry, value: encode(entry.value) })) ?? null };
    if (value.kind !== "object" || value.value === null) return value;
    const input = value.value;
    const node = compositeNode(signature, { reference: input.type, type: "EXT" });
    const constructor = node?.constructorCalls?.constructors.find((item) => item.id === input.constructorId);
    return {
      ...value,
      value: {
        ...input,
        arguments: input.arguments.map((argument) => {
          if (argument.state === "value") return { ...argument, value: encode(argument.value) };
          const formal = constructor?.parameters.find((item) => item.name === argument.name);
          const definition = constructorParameterDefinition(definitions, input.type, input.constructorId, argument.name);
          const literal = formal?.defaulted ? constructorDefaultValue(signature, compositeChildShape(formal.type, "ATTR_TYPE_"), definition?.defaultExpression) : undefined;
          return literal ? { name: argument.name, state: "value", value: literal } : argument;
        }),
      },
    };
  }
  return encode(value) as T;
}
