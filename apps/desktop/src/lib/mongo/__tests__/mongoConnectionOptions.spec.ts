import { describe, expect, it } from "vitest";
import { mongoConnectionUsesOidc, mongoSrvConnectionString, mongoUrlParam, mongoUrlParamIsTrue, setMongoUrlParam } from "@/lib/mongo/mongoConnectionOptions";

describe("mongoConnectionUsesOidc", () => {
  it("detects OIDC in structured URL params without case sensitivity", () => {
    expect(mongoConnectionUsesOidc("authSource=%24external&AUTHMECHANISM=mongodb-oidc")).toBe(true);
  });

  it("detects OIDC in mongodb and mongodb+srv connection strings", () => {
    expect(mongoConnectionUsesOidc(undefined, "mongodb://localhost/app?authMechanism=MONGODB-OIDC")).toBe(true);
    expect(mongoConnectionUsesOidc(undefined, "mongodb+srv://cluster.example.com/app?authMechanism=MONGODB%2DOIDC#fragment")).toBe(true);
  });

  it("does not classify non-OIDC or non-MongoDB URLs as OIDC", () => {
    expect(mongoConnectionUsesOidc("authMechanism=SCRAM-SHA-256")).toBe(false);
    expect(mongoConnectionUsesOidc(undefined, "postgres://localhost/app?authMechanism=MONGODB-OIDC")).toBe(false);
  });

  it("treats a connection string as authoritative over stale form params", () => {
    expect(mongoConnectionUsesOidc("authMechanism=MONGODB-OIDC", "mongodb://localhost/app?authMechanism=SCRAM-SHA-256")).toBe(false);
  });
});

describe("MongoDB URL param key case", () => {
  it("reads a key regardless of its case", () => {
    expect(mongoUrlParam("authsource=appdb&REPLICASET=rs0", "authSource")).toBe("appdb");
    expect(mongoUrlParamIsTrue("RETRYWRITES=false", "retryWrites")).toBe(false);
  });

  it("replaces an existing case variant instead of adding a duplicate key", () => {
    expect(setMongoUrlParam("authsource=appdb&replicaSet=rs0", "authSource", "admin")).toBe("replicaSet=rs0&authSource=admin");
  });

  it("clears every case variant when the value is empty", () => {
    expect(setMongoUrlParam("AUTHSOURCE=appdb&replicaSet=rs0", "authSource", "")).toBe("replicaSet=rs0");
  });

  it("does not duplicate a case-variant tlsCAFile in the SRV URL", () => {
    const url = mongoSrvConnectionString({ host: "cluster.mongodb.net", url_params: "TLSCAFILE=%2Fca.pem", ca_cert_path: "/other.pem" });
    expect((url.match(/tlscafile/gi) ?? []).length).toBe(1);
  });
});
