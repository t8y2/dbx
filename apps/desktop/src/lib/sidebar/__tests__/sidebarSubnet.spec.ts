import { expect, it } from "vitest";
import { connectionSubnet, groupConnectionsBySubnet } from "../sidebarLayout";
import type { SidebarLayout } from "@/types/database";

it("previews IPv4 network boundaries and leaves other endpoints alone", () => {
  expect(connectionSubnet("172.20.4.1", 8)).toBe("172.0.0.0/8");
  expect(connectionSubnet("172.20.4.1", 16)).toBe("172.20.0.0/16");
  expect(connectionSubnet("172.20.4.1", 24)).toBe("172.20.4.0/24");
  for (const host of ["localhost", "::1", "256.1.2.3", "1.2.3", "01.2.3.4", "1.2.3.4:3306"]) expect(connectionSubnet(host, 24)).toBeUndefined();
});

it("moves selected connections once, preserving other members and reusing the top-level subnet", () => {
  const layout: SidebarLayout = {
    groups: [{ id: "old", name: "172.0.0.0/8", collapsed: true }],
    order: [
      {
        type: "group",
        id: "old",
        children: [
          { type: "connection", id: "a" },
          { type: "connection", id: "other" },
        ],
      },
      { type: "connection", id: "b" },
    ],
  };
  const selected = [
    { id: "a", host: "192.168.1.1" },
    { id: "b", host: "172.16.2.3" },
  ];
  const next = groupConnectionsBySubnet(layout, selected, 8);
  expect(next.groups[0].collapsed).toBe(false);
  expect(layout.groups[0].collapsed).toBe(true);
  expect(next.groups.map((group) => group.name)).toEqual(["172.0.0.0/8", "192.0.0.0/8"]);
  expect(next.order).toMatchObject([{ id: "old", children: [{ id: "other" }, { id: "b" }] }, { children: [{ id: "a" }] }]);
  expect(groupConnectionsBySubnet(next, selected, 8)).toBe(next);
  expect(layout.order).toMatchObject([{ children: [{ id: "a" }, { id: "other" }] }, { id: "b" }]);
});

it("does not expand unrelated folders or folders whose members already belong there", () => {
  const layout: SidebarLayout = {
    groups: [
      { id: "existing", name: "10.0.0.0/8", collapsed: true },
      { id: "unrelated", name: "other", collapsed: true },
    ],
    order: [
      { type: "group", id: "existing", children: [{ type: "connection", id: "a" }] },
      { type: "group", id: "unrelated", children: [] },
      { type: "connection", id: "b" },
    ],
  };
  const next = groupConnectionsBySubnet(
    layout,
    [
      { id: "a", host: "10.0.0.2" },
      { id: "b", host: "172.16.0.2" },
    ],
    8,
  );
  expect(next.groups.map((group) => group.collapsed)).toEqual([true, true, false]);
});
