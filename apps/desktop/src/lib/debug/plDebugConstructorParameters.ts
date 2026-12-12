import type { PlDebugConstructorParameterDefinition } from "./plDebugProtocol";
import type { CompositeReference } from "./plDebugComposite";

export function constructorParameterDefinition(definitions: PlDebugConstructorParameterDefinition[] | undefined, reference: CompositeReference, id: string, name: string) {
  return definitions?.find((item) => item.reference.owner === reference.owner && (item.reference.packageName ?? null) === reference.packageName && item.reference.typeName === reference.typeName && item.constructorId === id && item.name === name);
}
