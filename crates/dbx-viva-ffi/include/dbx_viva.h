#ifndef DBX_VIVA_H
#define DBX_VIVA_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct dbx_viva_session dbx_viva_session;

uint32_t dbx_viva_abi_version(void);

/*
 * Open a core session from UTF-8 JSON with stateDir, database, and connection
 * (a DBX ConnectionConfig). On success sets session and returns NULL.
 * On failure returns a UTF-8 JSON object with an error string.
 */
char *dbx_viva_open(const char *options_json, dbx_viva_session **session, size_t *size);

/*
 * Execute one SQL statement from UTF-8 JSON with sql and an optional pageSize,
 * which limits a pageable query to its first rows as DBX does. Returns UTF-8 JSON
 * with result (executedSql and query, a DBX QueryResult) or error. The byte count
 * excludes the terminating NUL.
 * Release every non-NULL returned string exactly once with dbx_viva_free.
 */
char *dbx_viva_query(const dbx_viva_session *session, const char *request_json, size_t *size);

/*
 * Describe the table a UTF-8 SQL query reads, for editing its result. Returns
 * UTF-8 JSON with result (editability, columns and indexes) or error. A query that
 * does not read one table has no columns or indexes.
 */
char *dbx_viva_describe(const dbx_viva_session *session, const char *sql, size_t *size);

/*
 * Render selected cells as clipboard text from a UTF-8 JSON DBX
 * DataGridExtractRequest, with spreadsheet formulas made inert. Returns UTF-8 JSON
 * with result (a DataGridExtractResult, whose text is the output) or error. It needs
 * no session.
 */
char *dbx_viva_extract(const char *request_json, size_t *size);

/* Close after all calls using this session finish. NULL is accepted. */
void dbx_viva_close(dbx_viva_session *session);
void dbx_viva_free(char *response);

#ifdef __cplusplus
}
#endif
#endif
