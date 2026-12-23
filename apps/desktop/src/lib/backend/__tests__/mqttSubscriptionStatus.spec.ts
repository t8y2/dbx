import { describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { mqttListSubscriptionStatuses } from "../mqtt-tauri";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn().mockResolvedValue(undefined) }));

describe("MQTT subscription status transport #17589", () => {
  it("invokes the runtime subscription status command with the connection id", async () => {
    await mqttListSubscriptionStatuses("conn");
    expect(invoke).toHaveBeenLastCalledWith("mqtt_list_subscription_statuses", { connectionId: "conn" });
  });
});
