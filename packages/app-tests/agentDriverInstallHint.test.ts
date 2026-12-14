import assert from "node:assert/strict";
import { test } from "vitest";
import { agentDriverInstallKey, appendAgentDriverUpdateHint, hasAgentDriverUpdate, showAgentDriverInstallHint } from "../../apps/desktop/src/lib/connection/agentDriverInstallHint.ts";

test("hides the agent driver install hint when the selected driver is installed", () => {
  assert.equal(showAgentDriverInstallHint("informix", [{ db_type: "informix", installed: true }]), false);
});

test("shows the agent driver install hint when the selected driver is missing", () => {
  assert.equal(showAgentDriverInstallHint("informix", [{ db_type: "informix", installed: false }]), true);
});

test("shows the agent driver install hint for TDengine when missing", () => {
  assert.equal(showAgentDriverInstallHint("tdengine", [{ db_type: "tdengine", installed: false }]), true);
});

test("shows the agent driver install hint for Access when missing", () => {
  assert.equal(showAgentDriverInstallHint("access", [{ db_type: "access", installed: false }]), true);
});

test("installs the MongoDB Legacy agent before testing a legacy MongoDB connection", () => {
  assert.equal(agentDriverInstallKey("mongodb", "mongodb-legacy"), "mongodb");
  assert.equal(showAgentDriverInstallHint("mongodb", [{ db_type: "mongodb", installed: false }], "mongodb-legacy"), true);
  assert.equal(showAgentDriverInstallHint("mongodb", [{ db_type: "mongodb", installed: true }], "mongodb-legacy"), false);
  assert.equal(showAgentDriverInstallHint("mongodb", [{ db_type: "mongodb", installed: false }], "mongodb"), false);
});

test("does not show agent driver install hints for built-in database types", () => {
  assert.equal(showAgentDriverInstallHint("mysql", [{ db_type: "informix", installed: false }]), false);
});

test("uses the unified Oracle driver for legacy Oracle profiles", () => {
  assert.equal(showAgentDriverInstallHint("oracle", [{ db_type: "oracle", installed: false }], "oracle-10g"), true);
  assert.equal(showAgentDriverInstallHint("oracle", [{ db_type: "oracle", installed: true }], "oracle"), false);
  assert.equal(showAgentDriverInstallHint("oracle", [{ db_type: "oracle", installed: true }], "oracle-legacy"), false);
  assert.equal(showAgentDriverInstallHint("oracle", [{ db_type: "oracle", installed: false }], "oracle"), true);
});

test("DB2 z/OS reuses the db2 agent instead of requesting a db2-zos driver", () => {
  // The backend install endpoint resolves the key against the driver registry, so
  // returning "db2-zos" fails with "Unknown driver type: db2-zos". The z/OS
  // profile only changes the catalog surface, not the agent binary.
  assert.equal(agentDriverInstallKey("db2", "db2-zos"), "db2");
  assert.equal(agentDriverInstallKey("db2", "db2"), "db2");
  assert.equal(agentDriverInstallKey("db2"), "db2");
  assert.equal(showAgentDriverInstallHint("db2", [{ db_type: "db2", installed: true }], "db2-zos"), false);
  assert.equal(showAgentDriverInstallHint("db2", [{ db_type: "db2", installed: false }], "db2-zos"), true);
});

test("uses the GBase 8a agent for generic, missing, and explicit 8a profiles", () => {
  const drivers = [
    { db_type: "gbase8a", installed: true },
    { db_type: "gbase8s", installed: false },
  ];

  assert.equal(showAgentDriverInstallHint("gbase", drivers), false);
  assert.equal(showAgentDriverInstallHint("gbase", drivers, "gbase"), false);
  assert.equal(showAgentDriverInstallHint("gbase", drivers, "gbase8a"), false);
});

test("maps GBase profiles to their matching agent driver keys", () => {
  assert.equal(agentDriverInstallKey("gbase"), "gbase8a");
  assert.equal(agentDriverInstallKey("gbase", "gbase"), "gbase8a");
  assert.equal(agentDriverInstallKey("gbase", "gbase8a"), "gbase8a");
  assert.equal(agentDriverInstallKey("gbase8s"), "gbase8s");
  assert.equal(agentDriverInstallKey("gbase8s", "gbase8s"), "gbase8s");
});

test("uses the selected GBase 8s agent for install hints", () => {
  assert.equal(
    showAgentDriverInstallHint(
      "gbase8s",
      [
        { db_type: "gbase", installed: true },
        { db_type: "gbase8s", installed: false },
      ],
      "gbase8s",
    ),
    true,
  );
  assert.equal(
    showAgentDriverInstallHint(
      "gbase8s",
      [
        { db_type: "gbase", installed: false },
        { db_type: "gbase8s", installed: true },
      ],
      "gbase8s",
    ),
    false,
  );
});

test("detects available updates for the selected agent driver", () => {
  assert.equal(hasAgentDriverUpdate("dameng", [{ db_type: "dameng", installed: true, update_available: true }], "dm"), true);
  assert.equal(hasAgentDriverUpdate("dameng", [{ db_type: "dameng", installed: true, update_available: false }], "dm"), false);
  assert.equal(hasAgentDriverUpdate("mysql", [{ db_type: "mysql", installed: true, update_available: true }]), false);
});

test("uses unified Oracle and selected profile keys for update hints", () => {
  assert.equal(hasAgentDriverUpdate("oracle", [{ db_type: "oracle", installed: true, update_available: true }], "oracle-10g"), true);
  assert.equal(
    hasAgentDriverUpdate(
      "gbase8s",
      [
        { db_type: "gbase", installed: true, update_available: false },
        { db_type: "gbase8s", installed: true, update_available: true },
      ],
      "gbase8s",
    ),
    true,
  );
});

test("uses one H2 agent for every H2 profile", () => {
  for (const profile of ["h2", "h2-v1", "h2-v2", "h2-v3", "h2-custom", "h2-legacy"]) {
    assert.equal(agentDriverInstallKey("h2", profile), "h2");
    assert.equal(showAgentDriverInstallHint("h2", [{ db_type: "h2", installed: true }], profile), false);
  }
});

test("appends agent driver update hints once", () => {
  const hint = "Driver update available.";
  assert.equal(appendAgentDriverUpdateHint("Original error", hint), "Original error\n\nDriver update available.");
  assert.equal(appendAgentDriverUpdateHint("Original error\n\nDriver update available.", hint), "Original error\n\nDriver update available.");
  assert.equal(appendAgentDriverUpdateHint("", hint), hint);
});
