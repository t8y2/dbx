import { describe, expect, it } from "vitest";
import { firebirdObjectWizardSql, type FirebirdWizardDraft } from "@/lib/sidebar/firebirdObjectWizard";

const trigger: FirebirdWizardDraft = {
  kind: "trigger",
  name: 'audit"orders',
  table: "Sales.Orders",
  active: false,
  position: "7",
  timing: "AFTER",
  events: ["INSERT", "UPDATE"],
  declarations: "DECLARE VARIABLE V INTEGER;",
  body: "V = NEW.ID;",
};

const procedure: FirebirdWizardDraft = {
  kind: "procedure",
  name: "READ_ORDERS",
  inputs: [{ name: "BUYER", type: "VARCHAR(40)" }],
  outputs: [{ name: 'NET"SUM', type: "DECIMAL(12, 2)" }],
  declarations: "DECLARE C CURSOR FOR (SELECT ID FROM ORDERS);",
  body: "SUSPEND;",
};

describe("Firebird object wizard", () => {
  it("quotes each name literally and keeps the order, state and events of a table trigger", () => {
    expect(firebirdObjectWizardSql(trigger)).toBe('CREATE TRIGGER "audit""orders" FOR "Sales.Orders"\nINACTIVE AFTER INSERT OR UPDATE POSITION 7\nAS\nDECLARE VARIABLE V INTEGER;\nBEGIN\nV = NEW.ID;\nEND;');
    expect(firebirdObjectWizardSql({ ...trigger, active: true, position: "32767", events: ["DELETE"] })).toContain("\nACTIVE AFTER DELETE POSITION 32767");
  });

  it.each(["", "-1", "1.5", "32768", "1e1"])("requires an integer trigger position in range: %s", (position) => {
    expect(firebirdObjectWizardSql({ ...trigger, position })).toBeNull();
  });

  it("rejects missing names and never falls back to a database trigger", () => {
    expect(firebirdObjectWizardSql({ ...trigger, table: " " })).toBeNull();
    expect(firebirdObjectWizardSql({ ...trigger, events: [] })).toBeNull();
    expect(firebirdObjectWizardSql({ ...procedure, name: "" })).toBeNull();
  });

  it("keeps declarations before BEGIN, quotes parameters and never replaces an existing procedure", () => {
    expect(firebirdObjectWizardSql(procedure)).toBe('CREATE PROCEDURE "READ_ORDERS" (\n  "BUYER" VARCHAR(40)\n)\nRETURNS (\n  "NET""SUM" DECIMAL(12, 2)\n)\nAS\nDECLARE C CURSOR FOR (SELECT ID FROM ORDERS);\nBEGIN\nSUSPEND;\nEND;');
    expect(firebirdObjectWizardSql({ ...procedure, inputs: [], outputs: [], declarations: "", body: "" })).toBe('CREATE PROCEDURE "READ_ORDERS"\nAS\nBEGIN\n\nEND;');
  });

  it("blocks incomplete and duplicate parameters instead of silently dropping them", () => {
    for (const input of [
      { name: "V", type: "" },
      { name: " ", type: "INTEGER" },
      { name: "X", type: "INTEGER; END" },
      { name: 'NET"SUM', type: "INTEGER" },
    ]) {
      expect(firebirdObjectWizardSql({ ...procedure, inputs: [input] })).toBeNull();
    }
  });
});
