import { describe, expect, it } from "vitest";
import { encodeRoutineParameters, parameterDraft, parameterInputShape, routineInputComplete } from "../plDebugParameters";
import type { PlDebugParameterDefinition, PlDebugTargetSignature } from "../plDebugProtocol";

const argument: PlDebugParameterDefinition = {
  name: "p",
  position: 1,
  sequence: 1,
  dataLevel: 0,
  mode: "IN",
  type: "NUMBER",
  typeOwner: null,
  typeName: null,
  typeSubname: null,
  defaulted: "N",
};
const signature: PlDebugTargetSignature = { schema: "APP", objectName: "P", packageName: null, objectType: "PROCEDURE", objectId: "1", subprogramId: 1, status: "VALID", arguments: [argument] };

it("matches the Oracle package and subtype names in the type graph", () => {
  const reference = { owner: "APP", packageName: "TIME_TYPES", typeName: "EVENT_TIME" };
  const timestamp = { ...argument, type: "TIMESTAMP WITH TIME ZONE", typeOwner: reference.owner, typeName: reference.packageName, typeSubname: reference.typeName };
  const typed: PlDebugTargetSignature = {
    ...signature,
    arguments: [timestamp],
    signatureVersion: 2,
    metadataPreparation: "type_only",
    typeBindings: [{ sequence: 1, reference }],
    typeGraph: {
      versions: [],
      nodes: [
        {
          reference,
          definition: { TYPECODE: "SUBTYPE", ATTRIBUTES: "0" },
          attributes: [{ ATTR_NO: "0", ATTR_NAME: "NULL", SCALE: "6", ATTR_TYPE_NAME: "TIMESTAMP(6) WITH TIME ZONE" }],
          collections: [],
        },
      ],
    },
  };
  expect(parameterInputShape(typed, timestamp)).toEqual({ type: timestamp.type });
  expect(parameterInputShape(typed, { ...timestamp, typeSubname: "OTHER" })?.reference).toEqual(reference);
});

describe.each(["execute", "debug"] as const)("routine input for %s", (source) => {
  it("retains the initial scalar policy without sending a default expression as a value", () => {
    const scalar = parameterDraft(argument, signature, source);
    expect(scalar.inputState).toBe(source === "execute" ? "null" : "value");
    const draft = parameterDraft({ ...argument, defaulted: "Y", defaultExpression: "42" }, signature, source);
    expect(encodeRoutineParameters([draft], true)[0]).toMatchObject({ inputState: "default", value: null });
    expect(parameterDraft({ ...argument, mode: "OUT" }, signature, source).inputState).toBeUndefined();
  });

  it("validates binary floats and time zone values only when supplied", () => {
    const binary = parameterDraft({ ...argument, type: "BINARY_FLOAT" }, signature, source);
    binary.inputState = "value";
    binary.value = "FFFF";
    expect(routineInputComplete(binary, signature, argument)).toBe(false);
    binary.value = "3f800000";
    expect(routineInputComplete(binary, signature, argument)).toBe(true);
    const timestamp = { ...argument, type: "TIMESTAMP WITH TIME ZONE" };
    const draft = parameterDraft(timestamp, signature, source);
    draft.inputState = "value";
    expect(routineInputComplete(draft, signature, timestamp)).toBe(false);
    draft.typedValue = { kind: "timestamp_tz", value: { local: "2025-01-01T00:00:00", offset: "+08:00", region: null } };
    expect(routineInputComplete(draft, signature, timestamp)).toBe(true);
    draft.inputState = "null";
    expect(routineInputComplete(draft, signature, timestamp)).toBe(true);
  });
});
