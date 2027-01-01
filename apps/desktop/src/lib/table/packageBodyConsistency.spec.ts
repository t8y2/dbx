import { describe, expect, it } from "vitest";
import { diffPackageBody, extractPackageMemberNames } from "./packageBodyConsistency";

const specSource = `PACKAGE TRANS_SPN07_TNL_ROUTE_PK_TEST AS
  FUNCTION F_GET_TOPO_RMUID_BY_PORT(V_EMSNAME VARCHAR2, V_FIRST_PORT_RMUID VARCHAR2) RETURN VARCHAR2;
  --PROCEDURE P_INSERT_FULL_BY_TOPO_RMUID(V_TUNNEL_RMUID VARCHAR2);
  PROCEDURE P_TOPO_SUMMARY(V_EMSNAME VARCHAR2, V_TUNNEL_INT_ID NUMBER);
  --wlzy.TRANS_SPN_LBS 查询LBS路径数量
  FUNCTION F_GET_GROUP_LIST(V_TNL_RMUID VARCHAR2) RETURN TRANS_SPN07_TNL_ROUTE_PK_TEST$T_GROUPNO_INFO[];
  PROCEDURE P_CHECK_TRANS_PATH_ROUTE(V_EMS_NAME VARCHAR2, IN_PATH_ID VARCHAR2);
  PROCEDURE P_MAIN(V_EMS_NAME VARCHAR2, LINE_NUM_FOREACH NUMBER);
END TRANS_SPN07_TNL_ROUTE_PK_TEST;`;

const bodySource = `CREATE OR REPLACE PACKAGE BODY TRANS_SPN07_TNL_ROUTE_PK_TEST AS
  FUNCTION F_GET_TOPO_RMUID_BY_PORT(V_EMSNAME VARCHAR2, V_FIRST_PORT_RMUID VARCHAR2) RETURN VARCHAR2 IS
    V_RESULT VARCHAR2(64);
  BEGIN
    RETURN V_RESULT;
  END;

  PROCEDURE P_TOPO_SUMMARY(V_EMSNAME VARCHAR2, V_TUNNEL_INT_ID NUMBER) IS
    FUNCTION LOCAL_HELPER(ID NUMBER) RETURN NUMBER IS
    BEGIN
      RETURN ID;
    END;
  BEGIN
    NULL;
  END;

  FUNCTION F_GET_GROUP_LIST(V_TNL_RMUID VARCHAR2) RETURN TRANS_SPN07_TNL_ROUTE_PK_TEST$T_GROUPNO_INFO[] IS
  BEGIN
    RETURN NULL;
  END;

  PROCEDURE P_CHECK_TRANS_PATH_ROUTE(V_EMS_NAME VARCHAR2, IN_PATH_ID VARCHAR2) IS
  BEGIN
    NULL;
  END;

  PROCEDURE P_MAIN(V_EMS_NAME VARCHAR2, LINE_NUM_FOREACH NUMBER) IS
  BEGIN
    NULL;
  END;
END TRANS_SPN07_TNL_ROUTE_PK_TEST;`;

describe("extractPackageMemberNames", () => {
  it("collects package level members and ignores commented ones", () => {
    expect([...extractPackageMemberNames(specSource)].sort()).toEqual(["F_GET_GROUP_LIST", "F_GET_TOPO_RMUID_BY_PORT", "P_CHECK_TRANS_PATH_ROUTE", "P_MAIN", "P_TOPO_SUMMARY"]);
  });

  it("ignores subprograms nested inside another subprogram", () => {
    const names = extractPackageMemberNames(bodySource);
    expect(names.has("LOCAL_HELPER")).toBe(false);
    expect(names.has("P_MAIN")).toBe(true);
  });

  it("ignores PROCEDURE/FUNCTION keywords inside string literals", () => {
    const source = `PACKAGE P_TEST AS
  PROCEDURE P_REAL(V_NOTE VARCHAR2 := 'PROCEDURE P_FAKE; FUNCTION F_FAKE;');
END P_TEST;`;
    expect([...extractPackageMemberNames(source)]).toEqual(["P_REAL"]);
  });

  it("merges overloaded subprograms by name", () => {
    const spec = `PACKAGE P_TEST AS
  PROCEDURE P_OVERLOADED(V_ID NUMBER);
  PROCEDURE P_OVERLOADED(V_NAME VARCHAR2);
END P_TEST;`;
    const body = `PACKAGE BODY P_TEST AS
  PROCEDURE P_OVERLOADED(V_ID NUMBER) IS
  BEGIN
    NULL;
  END;
  PROCEDURE P_OVERLOADED(V_NAME VARCHAR2) IS
  BEGIN
    NULL;
  END;
END P_TEST;`;
    expect(extractPackageMemberNames(spec).size).toBe(1);
    expect(diffPackageBody(spec, body)).toEqual({ missingInSpec: [], missingInBody: [] });
  });
});

describe("diffPackageBody", () => {
  it("reports nothing when specification and body match", () => {
    expect(diffPackageBody(specSource, bodySource)).toEqual({ missingInSpec: [], missingInBody: [] });
  });

  it("reports body members missing from the specification", () => {
    const bodyWithExtra = bodySource.replace("  PROCEDURE P_MAIN", "  PROCEDURE P_NEW_ONLY_IN_BODY(V_ID NUMBER) IS\n  BEGIN\n    NULL;\n  END;\n\n  PROCEDURE P_MAIN");
    expect(diffPackageBody(specSource, bodyWithExtra).missingInSpec).toEqual(["P_NEW_ONLY_IN_BODY"]);
  });

  it("reports specification members missing from the body", () => {
    const bodyMissingMain = bodySource.replace(/  PROCEDURE P_MAIN[\s\S]*?END;\n/, "");
    expect(diffPackageBody(specSource, bodyMissingMain).missingInBody).toEqual(["P_MAIN"]);
  });
});
