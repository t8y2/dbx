module github.com/t8y2/dbx/agents/drivers/oracle-go

go 1.25.0

require (
	github.com/godror/godror v0.52.1-0.20261120194600-bc8b643b56ac
	github.com/sijms/go-ora/v2 v2.9.0
	golang.org/x/text v0.22.0
)

require (
	github.com/VictoriaMetrics/easyproto v0.1.4 // indirect
	github.com/go-logfmt/logfmt v0.6.0 // indirect
	github.com/godror/knownpb v0.3.0 // indirect
	google.golang.org/protobuf v1.36.6 // indirect
)

replace github.com/sijms/go-ora/v2 => github.com/Ezreal-byte/go-ora/v2 v2.9.1-0.20261208054100-67aef93634fb
