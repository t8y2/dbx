#!/usr/bin/env bash
# Verify that the DB2 agent jar actually contains the fixes, instead of
# trusting BUILD SUCCESSFUL or a file timestamp.
#
# Usage:
#   ./verify-db2-jar.sh                                  # check the installed jar
#   ./verify-db2-jar.sh drivers/db2/build/libs/x.jar     # check a build output
#
# Exits non-zero when any fix is missing, so it can gate a build step.

set -u

JAR="${1:-$HOME/.dbx-web/agents/drivers/db2/agent.jar}"
JAVAP="${JAVAP:-C:/Users/vn0lrn9/tools/jdk-21.0.13.1+2/bin/javap.exe}"

if [ ! -f "$JAR" ]; then
    echo "FAIL: jar not found: $JAR" >&2
    exit 1
fi

if [ ! -x "$JAVAP" ]; then
    echo "FAIL: javap not found: $JAVAP (set JAVAP=/path/to/javap)" >&2
    exit 1
fi

disasm() { "$JAVAP" -c -p -cp "$JAR" com.dbx.agent.db2.Db2Agent 2>/dev/null; }
members() { "$JAVAP" -p -cp "$JAR" com.dbx.agent.db2.Db2Agent 2>/dev/null; }

fail=0
check() {
    local label="$1" actual="$2" expected="$3"
    if [ "$actual" = "$expected" ]; then
        printf 'OK   %-34s %s\n' "$label" "$actual"
    else
        printf 'FAIL %-34s got %s, want %s\n' "$label" "$actual" "$expected" >&2
        fail=1
    fi
}

# DB2 special registers take a space; the underscored form fails with -206/42703.
check "CURRENT SERVER (space, correct)" "$(disasm | grep -c 'CURRENT SERVER')" "1"
check "CURRENT_SERVER (underscore, wrong)" "$(disasm | grep -c 'CURRENT_SERVER')" "0"
# JCC -4461: a property must not appear in both the URL and Properties.
check "urlDeclaresParam (dedupe fix)" "$(members | grep -c 'urlDeclaresParam')" "1"

echo
echo "jar: $JAR"
[ "$fail" -eq 0 ] && echo "OK: jar contains every fix" || echo "FAILED: rebuild the jar and reinstall it" >&2
exit "$fail"
