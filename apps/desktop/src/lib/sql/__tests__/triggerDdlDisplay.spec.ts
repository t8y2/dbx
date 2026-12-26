import { describe, expect, it } from "vitest";
import { formatSidebarDdlTemplateForDisplay } from "@/lib/sidebar/sidebarDdlTemplate";
import { formatSqlForDisplay, formatSqlText } from "@/lib/sql/sqlFormatter";
import { formatDdlForDisplay } from "@/lib/sql/ddlDisplay";

describe("table DDL with triggers (#17813)", () => {
  const ddl = `CREATE TABLE "MONDATA"."AA_AEST" ("ID" NUMBER, "UPDATE_TIME" DATE);
CREATE INDEX "MONDATA"."IDX_ID" ON "MONDATA"."AA_AEST" ("ID");
CREATE OR REPLACE TRIGGER "MONDATA"."TRI_AA_AEST" BEFORE INSERT OR UPDATE ON AA_AEST FOR EACH ROW
BEGIN IF inserting THEN :new.update_time := sysdate; ELSIF updating THEN :new.update_time := sysdate; END IF; END;
ALTER TRIGGER "MONDATA"."TRI_AA_AEST" ENABLE;
COMMENT ON COLUMN "MONDATA"."AA_AEST"."ID" IS 'MONDATA.TRI_AA_AEST';`;

  it.each(["oracle", "dameng"] as const)("formats %s triggers independently of the surrounding statements", async (dialect) => {
    const options = { dialect, databaseType: dialect, includeDatabaseName: false, quoteIdentifiers: true };
    const formatted = await formatDdlForDisplay(ddl, options);

    expect(formatted).toContain('CREATE INDEX "IDX_ID" ON "AA_AEST" ("ID");');
    expect(formatted).toContain(`CREATE OR REPLACE TRIGGER "TRI_AA_AEST" BEFORE INSERT OR UPDATE ON AA_AEST FOR EACH ROW
BEGIN
  IF inserting THEN
    :new.update_time := sysdate;
  ELSIF updating THEN
    :new.update_time := sysdate;
  END IF;
END;`);
    expect(formatted).toContain('ALTER TRIGGER "TRI_AA_AEST" ENABLE;');
    expect(formatted).toContain(`COMMENT ON COLUMN "AA_AEST"."ID" IS 'MONDATA.TRI_AA_AEST';`);
    expect(await formatDdlForDisplay(formatted, options)).toBe(formatted);
  });

  it.each(["oracle", "dameng"] as const)("uses the same %s trigger layout in the sidebar and the SQL editor", async (dialect) => {
    const formatted = await formatSqlForDisplay(ddl, dialect);
    const sidebar = formatSidebarDdlTemplateForDisplay(formatted, dialect, dialect, false, "MONDATA", true, { includeDdlStorage: true, compactDdlSql: false });
    expect(sidebar).toBe(await formatDdlForDisplay(ddl, { dialect, databaseType: dialect, includeDatabaseName: false, quoteIdentifiers: true }));

    const editor = await formatSqlText(ddl, dialect);
    expect(editor).toContain('CREATE OR REPLACE TRIGGER "MONDATA"."TRI_AA_AEST" BEFORE INSERT OR UPDATE ON AA_AEST FOR EACH ROW\nBEGIN\n  IF inserting THEN');
    expect(await formatSqlText(editor, dialect)).toBe(editor);
  });

  it("keeps owner names when requested and respects the configured indentation", async () => {
    const formatted = await formatDdlForDisplay(ddl, { dialect: "oracle", databaseType: "oracle", includeDatabaseName: true, quoteIdentifiers: true }, { useTabs: true, customRulesEnabled: true, emptyLineMode: "remove" });
    expect(formatted).toContain(';\nCREATE OR REPLACE TRIGGER "MONDATA"."TRI_AA_AEST"');
    expect(formatted).toContain("\n\tIF inserting THEN\n\t\t:new.update_time := sysdate;");
    expect(formatted).toContain('END;\nALTER TRIGGER "MONDATA"."TRI_AA_AEST" ENABLE;');
  });

  it("preserves all Oracle compound trigger sections and their final delimiter", async () => {
    const source = `CREATE OR REPLACE TRIGGER APP.TR_COUNT FOR INSERT ON APP.T
COMPOUND TRIGGER
BEFORE EACH ROW IS
BEGIN
  :NEW.ID := APP.SEQ.NEXTVAL;
END BEFORE EACH ROW;
AFTER STATEMENT IS
BEGIN
  NULL;
END AFTER STATEMENT;
END TR_COUNT;
/
ALTER TRIGGER APP.TR_COUNT ENABLE;`;
    const options = { dialect: "oracle", databaseType: "oracle", includeDatabaseName: false, quoteIdentifiers: true } as const;
    const formatted = await formatDdlForDisplay(source, options);
    const trigger = formatted.slice(0, formatted.indexOf("\n/\n"));

    expect(trigger).toContain("END BEFORE EACH ROW;");
    expect(trigger).toContain("END AFTER STATEMENT;");
    expect(trigger.split("\n").at(-1)).toBe("END TR_COUNT;");
    expect(formatted).toMatch(/\n\/\n\n?ALTER TRIGGER TR_COUNT ENABLE;$/);
    expect(await formatDdlForDisplay(formatted, options)).toBe(formatted);
  });

  it("keeps separate trigger blocks, slash delimiters and cross-schema references intact", async () => {
    const source = `CREATE TABLE APP.T (ID NUMBER);
CREATE OR REPLACE EDITIONABLE TRIGGER APP.TR1 BEFORE INSERT ON APP.T FOR EACH ROW
BEGIN :new.id := APP.SEQ.NEXTVAL; END; -- APP.TR1
/
ALTER TRIGGER APP.TR1 ENABLE;
CREATE NONEDITIONABLE TRIGGER APP.TR2 AFTER UPDATE ON OTHER.T
BEGIN audit.log('APP.TR2; END;'); END;
/
ALTER TRIGGER APP.TR2 DISABLE;`;
    const formatted = await formatDdlForDisplay(source, { dialect: "oracle", databaseType: "oracle", includeDatabaseName: false, quoteIdentifiers: true });

    expect(formatted).toContain("CREATE OR REPLACE EDITIONABLE TRIGGER TR1 BEFORE INSERT ON T FOR EACH ROW\nBEGIN\n  :new.id := APP.SEQ.NEXTVAL;\nEND; -- APP.TR1\n/\n");
    expect(formatted).toContain("ALTER TRIGGER TR1 ENABLE;");
    expect(formatted).toContain("CREATE NONEDITIONABLE TRIGGER TR2 AFTER UPDATE ON OTHER.T\nBEGIN\n  audit.log('APP.TR2; END;');\nEND;\n/\n");
    expect(formatted).toContain("ALTER TRIGGER TR2 DISABLE;");
  });
});
