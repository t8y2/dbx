import { vi, it, expect } from "vitest";
import { ref } from "vue";
import { useMultiDbTargetSelection } from "../useMultiDbTargetSelection";
vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => {
    const connections = ["mysql", "duckdb", "clickhouse", "redis", "mongodb"].map((id) => ({ id, name: id, db_type: id }));
    return { connections, getConfig: (id: string) => connections.find((c) => c.id === id) };
  },
}));
vi.mock("@/composables/useDatabaseOptions", () => ({ useDatabaseOptions: () => ({}) }));
vi.mock("@/composables/useSchemaOptions", () => ({ useSchemaOptions: () => ({}) }));
it("keeps scripts homogeneous while exposing SQL batch targets only after opt-in", async () => {
  const mixed = ref(false);
  const selection = useMultiDbTargetSelection(ref("mysql" as const), mixed);
  const ids = () => selection.compatibleConnections.value.map((c) => c.id);
  expect(ids()).toEqual(["mysql"]);
  const target = { connectionId: "duckdb", database: "main" };
  expect(await selection.validateTarget(target)).toMatchObject({ state: "invalid", reason: "targetTypeMismatch" });
  mixed.value = true;
  expect(ids()).toEqual(["clickhouse", "duckdb", "mysql"]);
  expect(await selection.validateTarget(target, true)).toMatchObject({ state: "invalid", reason: "targetTypeMismatch" });
  expect(await selection.validateTarget(target)).not.toMatchObject({ reason: "targetTypeMismatch" });
});
