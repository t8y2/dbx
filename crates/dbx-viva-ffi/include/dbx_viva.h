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
 * Open a core session from UTF-8 JSON with stateDir, ownDir and connections (an array of
 * DBX ConnectionConfig). On success sets session and returns NULL. On failure
 * returns a UTF-8 JSON object with an error string.
 */
char *dbx_viva_open(const char *options_json, dbx_viva_session **session, size_t *size);

/*
 * Call a method with UTF-8 JSON parameters. src/methods.rs lists the methods.
 * Returns UTF-8 JSON with result or error; the byte count excludes the terminating
 * NUL. Calls may run at the same time on different threads, and each blocks until
 * its method is done. Release every non-NULL returned string exactly once with
 * dbx_viva_free.
 */
char *dbx_viva_call(const dbx_viva_session *session, const char *method, const char *params_json, size_t *size);

/* Close after all calls using this session finish. NULL is accepted. */
void dbx_viva_close(dbx_viva_session *session);
void dbx_viva_free(char *response);

#ifdef __cplusplus
}
#endif
#endif
