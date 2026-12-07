const COSMOS_SQL_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

// Cosmos DB for NoSQL reserved keywords; a container named after one cannot appear bare in FROM.
const COSMOS_SQL_KEYWORDS = new Set(
  "and array as asc between by case cast convert cross desc distinct else end escape exists false for from group having in inner insert into is join left like limit not null offset on or order outer over right select set then top true udf undefined update value when where with".split(" "),
);

/**
 * Starter query for an Azure Cosmos DB container. The driver resolves the
 * container from the FROM clause; ids that are not Cosmos SQL identifiers
 * (for example `order-items`) or are reserved words (`order`) are quoted, and the driver sends them as `ROOT`.
 */
export function cosmosDbContainerQueryTemplate(container: string): string {
  if (COSMOS_SQL_IDENTIFIER.test(container) && !COSMOS_SQL_KEYWORDS.has(container.toLowerCase())) return `SELECT * FROM ${container} c`;
  return `SELECT * FROM ${JSON.stringify(container)} c`;
}
