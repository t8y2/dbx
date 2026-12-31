package main

import (
	"context"
	"encoding/json"
	"errors"
	"testing"

	"github.com/apache/iotdb-client-go/v2/client"
)

type exportMetadataSession struct {
	timeoutRecordingSession
	sql string
}

func (s *exportMetadataSession) ExecuteQueryStatement(_ context.Context, sql string, _ *int64) (*client.SessionDataSet, error) {
	s.sql = sql
	return nil, errors.New("recorded")
}

func TestExportMetadataUsesSelectedDatabase(t *testing.T) {
	for _, tc := range []struct{ method, schema, table, want string }{
		{"list_tables", "", "", "SHOW DEVICES root.selected.**"},
		{"get_columns", "", "d1", "SHOW TIMESERIES root.selected.d1.**"},
		{"get_table_ddl", "", "d1", "SHOW TIMESERIES root.selected.d1.**"},
		{"get_columns", "root.explicit", "d1", "SHOW TIMESERIES root.explicit.d1.**"},
		{"get_columns", "", "root.selected.a.b", "SHOW TIMESERIES root.selected.a.b.**"},
		{"get_columns", "", "`d.1`", "SHOW TIMESERIES root.selected.`d.1`.**"},
	} {
		recording := &exportMetadataSession{}
		s := &server{config: connectionConfig{Database: "root.default"}, client: &sessionClient{session: recording, dialect: client.TreeSqlDialect}}
		table, _ := json.Marshal(tc.table)
		schema, _ := json.Marshal(tc.schema)
		_, _, _ = s.dispatch(tc.method, map[string]json.RawMessage{"database": []byte(`"root.selected"`), "schema": schema, "table": table})
		if recording.sql != tc.want {
			t.Errorf("%s: sql=%q want %q", tc.method, recording.sql, tc.want)
		}
	}
}

func TestTreeDeviceQuotedMeasurementsAreNotChildDevices(t *testing.T) {
	device := "root.selected.`floor.1`"
	values := queryResult{Columns: []string{"Timeseries", "DataType"}, Rows: [][]any{
		{device + ".`temp.v1`", "FLOAT"},
		{device + ".`a``b.c`", "TEXT"},
		{device + ".child.value", "DOUBLE"},
		{"root.other.sensor", "BOOLEAN"},
	}}
	columns := treeTimeseriesColumns(device, values)
	if len(columns) != 2 || columns[0].Name != "`temp.v1`" || columns[1].Name != "`a``b.c`" {
		t.Fatalf("got %+v", columns)
	}
	for _, column := range columns {
		path := device + "." + column.Name
		if got := quoteTreePath(path); got != path {
			t.Fatalf("quoteTreePath(%q)=%q", path, got)
		}
	}
}

func (s *exportMetadataSession) ExecuteNonQueryStatement(_ context.Context, statement string) error {
	if statement != `USE "selected"` {
		return errors.New("wrong database")
	}
	return nil
}

func TestTableExportDescUsesSelectedDatabase(t *testing.T) {
	recording := &exportMetadataSession{}
	s := &server{config: connectionConfig{Database: "default", Dialect: client.TableSqlDialect}, client: &sessionClient{session: recording, dialect: client.TableSqlDialect}}
	_, _, _ = s.dispatch("get_columns", map[string]json.RawMessage{"database": []byte(`"selected"`), "table": []byte(`"t"`)})
	// The fixture returns an error so that the plain DESC fallback runs too.
	if recording.sql != `DESC "selected"."t"` {
		t.Fatalf("wrong DESC target: %s", recording.sql)
	}
}
