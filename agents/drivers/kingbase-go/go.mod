module github.com/t8y2/dbx/agents/drivers/kingbase-go

go 1.20

require gitea.com/kingbase/gokb v0.0.0-20201021123113-29bd62a876c3

require (
	github.com/emmansun/gmsm v0.29.8 // indirect
	golang.org/x/sys v0.30.0 // indirect
)

replace gitea.com/kingbase/gokb => ./third_party/gokb
