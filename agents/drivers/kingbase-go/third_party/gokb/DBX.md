# DBX KingbaseES driver patch

This directory contains the build sources produced by `go mod vendor` from
`gitea.com/kingbase/gokb v0.0.0-20201021123113-29bd62a876c3`
(module checksum `h1:QjslQNaH5Nuap5i4nijS0OYV6GMk5kqrAmgU90zBKd4=`).
See LICENSE.md and the notices in scram/scram.go.

The agent uses a local module replacement so both standard builds and
`-mod=mod` builds include the patch. The changes are in conn.go (authentication
code 13 and SCRAM mechanism selection), sm3_auth.go (HMAC-SM3 response) and
the module files. Authentication still runs inside the driver's existing TLS
connection. This does not implement a separate GM/TLS transport.

The DBX changes in conn.go and rows.go also preserve a connection-local
`sys.bit` OID supplied by the agent. `bit_type_test.go` checks that row
descriptions still distinguish native `BIT` from SQL Server flags without
altering the process-wide type map. Preserve this distinction on upgrade.

When replacing this copy with an upstream release, remove the replacement,
run `go mod tidy` and run `go test ./...` from the agent directory.
The password handshake test checks both SM3 and legacy MD5 packets. The SCRAM
test checks that a server advertising SCRAM-SM3 is answered with the SM3 hash
algorithm, while ordinary SCRAM-SHA-256 servers keep the existing path.

Preserve the `driver.Validator` implementation in conn_go18.go when updating
the driver. A protocol error can mark a session bad without returning
`driver.ErrBadConn`. The session must be dropped on release before a metadata
retry or fallback borrows a connection (see protocol_retry_test.go).

Keep the typed `UnexpectedSimpleQueryMessage` diagnostic in conn.go as well.
The sequence reader must distinguish a bad protocol response from an ordinary
server error with identical wording. The driver never replays a statement.
