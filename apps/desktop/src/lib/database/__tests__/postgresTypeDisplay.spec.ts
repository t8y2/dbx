import { describe, expect, it } from "vitest";
import { displayColumnDataType, isPostgresDisplayTypeDatabase, postgresUdtTypeName } from "@/lib/database/postgresTypeDisplay";

describe("postgresUdtTypeName", () => {
  it("maps canonical format_type names to pg_type.typname", () => {
    expect(postgresUdtTypeName("bigint")).toBe("int8");
    expect(postgresUdtTypeName("integer")).toBe("int4");
    expect(postgresUdtTypeName("smallint")).toBe("int2");
    expect(postgresUdtTypeName("character varying")).toBe("varchar");
    expect(postgresUdtTypeName("character")).toBe("bpchar");
    expect(postgresUdtTypeName("boolean")).toBe("bool");
    expect(postgresUdtTypeName("double precision")).toBe("float8");
    expect(postgresUdtTypeName("real")).toBe("float4");
    expect(postgresUdtTypeName("bit varying")).toBe("varbit");
    expect(postgresUdtTypeName("timestamp without time zone")).toBe("timestamp");
    expect(postgresUdtTypeName("timestamp with time zone")).toBe("timestamptz");
    expect(postgresUdtTypeName("time without time zone")).toBe("time");
    expect(postgresUdtTypeName("time with time zone")).toBe("timetz");
  });

  it("keeps modifiers attached to the rewritten base name", () => {
    expect(postgresUdtTypeName("character varying(64)")).toBe("varchar(64)");
    expect(postgresUdtTypeName("character(10)")).toBe("bpchar(10)");
    expect(postgresUdtTypeName("bit varying(8)")).toBe("varbit(8)");
    expect(postgresUdtTypeName("timestamp(3) without time zone")).toBe("timestamp(3)");
    expect(postgresUdtTypeName("time(6) with time zone")).toBe("timetz(6)");
  });

  it("keeps array suffixes on the rewritten element type", () => {
    expect(postgresUdtTypeName("integer[]")).toBe("int4[]");
    expect(postgresUdtTypeName("character varying(64)[]")).toBe("varchar(64)[]");
    expect(postgresUdtTypeName("timestamp with time zone[][]")).toBe("timestamptz[][]");
  });

  it("leaves unknown, already-short, and modifier-only names untouched", () => {
    for (const type of ["numeric(10,2)", "jsonb", "uuid", "text", "bytea", "date", "interval", "int8", "varchar(64)", "myschema.my_enum"]) {
      expect(postgresUdtTypeName(type)).toBe(type);
    }
  });

  it("does not rewrite quoted identifiers or empty input", () => {
    expect(postgresUdtTypeName('"character varying"')).toBe('"character varying"');
    expect(postgresUdtTypeName("")).toBe("");
  });
});

describe("displayColumnDataType", () => {
  it("applies udt spellings only to PostgreSQL-compatible engines", () => {
    expect(isPostgresDisplayTypeDatabase("postgres")).toBe(true);
    expect(isPostgresDisplayTypeDatabase("opengauss")).toBe(true);
    expect(isPostgresDisplayTypeDatabase("kingbase")).toBe(true);
    expect(isPostgresDisplayTypeDatabase("mysql")).toBe(false);
    expect(isPostgresDisplayTypeDatabase("redshift")).toBe(false);

    expect(displayColumnDataType("postgres", "character varying(64)")).toBe("varchar(64)");
    expect(displayColumnDataType("opengauss", "bigint")).toBe("int8");
    expect(displayColumnDataType("mysql", "character varying(64)")).toBe("character varying(64)");
    expect(displayColumnDataType(undefined, "bigint")).toBe("bigint");
  });
});

it("uses varchar labels on GaussDB without exposing PostgreSQL aliases for other types", () => {
  expect(displayColumnDataType("gaussdb", "character varying(60)")).toBe("varchar(60)");
  expect(displayColumnDataType("gaussdb", "CHARACTER VARYING(4)[]")).toBe("varchar(4)[]");
  expect(displayColumnDataType("gaussdb", "bigint")).toBe("bigint");
  expect(displayColumnDataType("gaussdb", '"character varying"')).toBe('"character varying"');
  expect(displayColumnDataType("mysql", "character varying(60)")).toBe("character varying(60)");
});
