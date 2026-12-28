module github.com/t8y2/dbx/agents/drivers/oracle-go

go 1.20

require (
	github.com/sijms/go-ora/v2 v2.9.0
	golang.org/x/text v0.22.0
)

// Temporary compatibility patch adding O5LOGON AUTH_NEWPASSWORD support for
// ORA-28001 expired password reset. Replace with t8y2/go-ora or upstream once merged.
replace github.com/sijms/go-ora/v2 => github.com/Ezreal-byte/go-ora/v2 v2.9.1-0.20261208054100-67aef93634fb
