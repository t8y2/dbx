import { expect, it } from "vitest";
import { createTransferDatabaseSql } from "../transferDatabase";

it("quotes a new database as one identifier and inherits MySQL defaults", () => {
  expect(createTransferDatabaseSql("sales`2026", { name: "sales", default_charset: "utf8mb4", default_collation: "utf8mb4_bin" })).toBe("CREATE DATABASE IF NOT EXISTS `sales``2026` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin");
});

it("uses target defaults when source metadata is unavailable or invalid", () => {
  expect(createTransferDatabaseSql("archive")).toBe("CREATE DATABASE IF NOT EXISTS `archive`");
  expect(createTransferDatabaseSql("archive", { name: "sales", default_charset: "utf8; SELECT 1" })).toBe(createTransferDatabaseSql("archive"));
});
