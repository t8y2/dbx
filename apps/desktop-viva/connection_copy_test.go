package main

import (
	"slices"
	"strings"
	"testing"
)

// The expected texts are what connectionUrlBuilder.ts makes of the same connections.
func TestAConnectionIsWrittenForOtherPrograms(t *testing.T) {
	for _, test := range []struct {
		config connectionConfig
		want   []string
	}{
		{connectionConfig{DatabaseType: "postgres", DriverProfile: "postgres", Host: "db", Port: 5432, Username: "a@b", Password: "p/1", Database: "my db", SSL: true}, []string{
			"Connection URL|postgresql://a%40b@db:5432/my%20db?sslmode=require",
			"Connection URL (with password)|postgresql://a%40b:p%2F1@db:5432/my%20db?sslmode=require",
			"JDBC URL|jdbc:postgresql://db:5432/my%20db?ssl=true",
			"JDBC URL (with credentials)|jdbc:postgresql://db:5432/my%20db?user=a%40b&password=p%2F1&ssl=true",
			"Host:Port|db:5432",
			"DSN (key=value)|host=db port=5432 user=a@b dbname='my db' sslmode=require",
			"DSN (with password)|host=db port=5432 user=a@b password=p/1 dbname='my db' sslmode=require",
			"psql Command|psql -h db -p 5432 -U a@b -d my db",
			"Password (plain)|p/1",
		}},
		{connectionConfig{DatabaseType: "mysql", DriverProfile: "mysql", Host: "db", Port: 3306, Username: "u", Database: "shop"}, []string{
			"Connection URL|mysql://u@db:3306/shop", "JDBC URL|jdbc:mysql://db:3306/shop", "Host:Port|db:3306",
		}},
		{connectionConfig{DatabaseType: "sqlserver", DriverProfile: "sqlserver", Host: "db", Port: 1433, Username: "sa", Password: "a;b}", URLParams: "applicationName=x y"}, []string{
			"Connection URL|mssql://sa@db:1433?applicationName=x y",
			"Connection URL (with password)|mssql://sa:a%3Bb%7D@db:1433?applicationName=x y",
			"JDBC URL|jdbc:sqlserver://db:1433;applicationName={x y}",
			"JDBC URL (with credentials)|jdbc:sqlserver://db:1433;user=sa;password={a;b}}};applicationName={x y}",
			"Host:Port|db:1433", "Password (plain)|a;b}",
		}},
		{connectionConfig{DatabaseType: "mysql", DriverProfile: "oceanbase", Host: "::1", Port: 2883, Username: "root@test#c", Password: "p"}, []string{
			"Connection URL|oceanbase://root@test%23c@[::1]:2883", "Connection URL (with password)|oceanbase://root@test%23c:p@[::1]:2883",
			"JDBC URL|jdbc:oceanbase://[::1]:2883", "Host:Port|[::1]:2883", "Password (plain)|p",
		}},
		{connectionConfig{DatabaseType: "clickhouse", DriverProfile: "clickhouse", Host: "db", Port: 8123, Username: "default", Password: "x!=", SSL: true}, []string{
			"Connection URL|clickhouse://default@db:8123?secure=1", "Connection URL (with password)|clickhouse://default:x%21=@db:8123?secure=1",
			"JDBC URL|jdbc:clickhouse://db:8123?ssl=true", "JDBC URL (with credentials)|jdbc:clickhouse://db:8123?user=default&password=x!%3D&ssl=true",
			"Host:Port|db:8123", "Password (plain)|x!=",
		}},
		{connectionConfig{DatabaseType: "opengauss", DriverProfile: "opengauss", Host: "a:1,b:2", Port: 5432, Username: "g", Password: "x", Database: "d"}, []string{
			"JDBC URL|jdbc:opengauss://a:1,b:2/d", "JDBC URL (with credentials)|jdbc:opengauss://a:1,b:2/d?user=g&password=x", "Host:Port|a:1,b:2", "Password (plain)|x",
		}},
		{connectionConfig{DatabaseType: "sqlite", DriverProfile: "sqlite", Host: "/x.db"}, nil},
	} {
		var got []string
		for _, text := range test.config.texts() {
			got = append(got, text.label+"|"+text.text)
			if strings.Contains(text.label, "assword") != text.secret && !strings.Contains(text.label, "credentials") {
				t.Errorf("%s is secret: %v", text.label, text.secret)
			}
		}
		if !slices.Equal(got, test.want) {
			t.Errorf("%s:\n%s\nwant\n%s", test.config.DriverProfile, strings.Join(got, "\n"), strings.Join(test.want, "\n"))
		}
	}
}
