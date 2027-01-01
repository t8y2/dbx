import type { DatabaseType, TreeNode } from "@/types/database";

// These views report the spaces visible to the session. Neither query needs DBA catalog access.
const postgres = `SELECT spcname AS tablespace_name,
       pg_catalog.pg_get_userbyid(spcowner) AS owner,
       spcoptions AS options
FROM pg_catalog.pg_tablespace
ORDER BY spcname`;
const oracle = `SELECT TABLESPACE_NAME, STATUS, CONTENTS, BLOCK_SIZE, LOGGING
FROM USER_TABLESPACES
ORDER BY TABLESPACE_NAME`;

export function tablespaceQuery(databaseType: DatabaseType | undefined, node: Pick<TreeNode, "connectionId" | "database" | "type">): string | undefined {
  if (!node.connectionId || node.database == null) return;
  if (databaseType === "postgres" && node.type === "database" && node.database) return postgres;
  // Oracle may expose schema roots directly under a connection with an empty database.
  if (databaseType === "oracle" && (node.type === "database" || node.type === "schema")) return oracle;
}
