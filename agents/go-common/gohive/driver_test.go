package gohive

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"fmt"
	"testing"

	"github.com/apache/thrift/lib/go/thrift"
	"github.com/beltran/gohive/hiveserver"
)

func TestWithFetchSize(t *testing.T) {
	ctx := WithFetchSize(context.Background(), 512)
	if value := fetchSizeFromContext(ctx); value != 512 {
		t.Fatalf("unexpected fetch size: %d", value)
	}
	if value := fetchSizeFromContext(WithFetchSize(ctx, 0)); value != 512 {
		t.Fatalf("non-positive fetch size should preserve context value, got %d", value)
	}
}

func TestCursorEffectiveFetchSize(t *testing.T) {
	connection := &connection{configuration: &connectConfiguration{FetchSize: 1000}}
	if value := (&cursor{conn: connection}).effectiveFetchSize(); value != 1000 {
		t.Fatalf("unexpected default fetch size: %d", value)
	}
	if value := (&cursor{conn: connection, fetchSize: 128}).effectiveFetchSize(); value != 128 {
		t.Fatalf("unexpected statement fetch size: %d", value)
	}
}

// Exercise database/sql's interface selection, not a direct call to QueryContext.
// Its legacy Query fallback silently drops the statement context.
type fetchProbe struct {
	maxRows   int64
	hasMore   bool
	onExecute func(context.Context) error
	fetchErr  error
	fetches   int
}

func (p *fetchProbe) Driver() driver.Driver { return &Driver{} }

func (p *fetchProbe) Connect(context.Context) (driver.Conn, error) {
	return &sqlConnection{conn: &connection{
		client:        hiveserver.NewTCLIServiceClient(p),
		configuration: &connectConfiguration{FetchSize: 50},
	}}, nil
}

func (p *fetchProbe) Call(ctx context.Context, method string, args, result thrift.TStruct) (thrift.ResponseMeta, error) {
	status := &hiveserver.TStatus{StatusCode: hiveserver.TStatusCode_SUCCESS_STATUS}
	switch out := result.(type) {
	case *hiveserver.TCLIServiceExecuteStatementResult:
		if p.onExecute != nil {
			if err := p.onExecute(ctx); err != nil {
				return thrift.ResponseMeta{}, err
			}
		}
		out.Success = &hiveserver.TExecuteStatementResp{Status: status, OperationHandle: &hiveserver.TOperationHandle{HasResultSet: true}}
	case *hiveserver.TCLIServiceGetResultSetMetadataResult:
		out.Success = &hiveserver.TGetResultSetMetadataResp{Status: status, Schema: &hiveserver.TTableSchema{}}
	case *hiveserver.TCLIServiceFetchResultsResult:
		p.fetches++
		if p.fetches == 1 && p.fetchErr != nil {
			return thrift.ResponseMeta{}, p.fetchErr
		}
		p.maxRows = args.(*hiveserver.TCLIServiceFetchResultsArgs).Req.MaxRows
		out.Success = &hiveserver.TFetchResultsResp{Status: status, HasMoreRows: &p.hasMore, Results: &hiveserver.TRowSet{
			Columns: []*hiveserver.TColumn{{I64Val: &hiveserver.TI64Column{}}},
		}}
	case *hiveserver.TCLIServiceCloseOperationResult:
		out.Success = &hiveserver.TCloseOperationResp{Status: status}
	default:
		return thrift.ResponseMeta{}, fmt.Errorf("unexpected call: %s", method)
	}
	return thrift.ResponseMeta{}, nil
}

func TestSQLExecPropagatesCancellationDuringSchemaSwitch(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	db := sql.OpenDB(&fetchProbe{onExecute: func(rpcContext context.Context) error {
		cancel()
		return rpcContext.Err()
	}})
	defer db.Close()
	conn, err := db.Conn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()

	if _, err := conn.ExecContext(ctx, "USE default"); !errors.Is(err, context.Canceled) {
		t.Fatalf("schema switch error = %v, want context canceled", err)
	}
}

func TestSQLQueryUsesStatementFetchSize(t *testing.T) {
	probe := &fetchProbe{}
	db := sql.OpenDB(probe)
	defer db.Close()
	conn, err := db.Conn(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	for _, test := range []struct{ size, want int }{{1000, 1000}, {0, 50}} {
		probe.maxRows = 0
		rows, err := conn.QueryContext(WithFetchSize(context.Background(), test.size), "SELECT id FROM t")
		if err != nil {
			t.Fatal(err)
		}
		if rows.Next() || rows.Err() != nil {
			t.Fatalf("expected empty result, got error %v", rows.Err())
		}
		if probe.maxRows != int64(test.want) {
			t.Errorf("fetch size %d: HS2 requested %d rows, want %d", test.size, probe.maxRows, test.want)
		}
	}
}

func TestSQLQueryReturnsFailedFetchWithoutAdvancingCursorAgain(t *testing.T) {
	fetchErr := errors.New("fetch response lost")
	probe := &fetchProbe{fetchErr: fetchErr}
	db := sql.OpenDB(probe)
	defer db.Close()
	rows, err := db.QueryContext(context.Background(), "SELECT id FROM t")
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	if rows.Next() || !errors.Is(rows.Err(), fetchErr) {
		t.Fatalf("fetch error = %v, want %v", rows.Err(), fetchErr)
	}
	if probe.fetches != 1 {
		t.Fatalf("issued %d FETCH_NEXT requests after a lost response, want one", probe.fetches)
	}
}

func TestSQLQueryRejectsEmptyNonterminalBatch(t *testing.T) {
	db := sql.OpenDB(&fetchProbe{hasMore: true})
	defer db.Close()
	rows, err := db.QueryContext(context.Background(), "SELECT id FROM t")
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	if rows.Next() || rows.Err() == nil {
		t.Fatal("empty batch with hasMoreRows=true must not silently end the export")
	}
}

func TestCursorAffectedRows(t *testing.T) {
	modified := float64(7)
	value := cursorAffectedRows(&cursor{operationHandle: &hiveserver.TOperationHandle{
		HasResultSet:     false,
		ModifiedRowCount: &modified,
	}})
	if value != 7 {
		t.Fatalf("unexpected affected rows: %d", value)
	}
}

func TestCursorAffectedRowsNormalizesMissingAndNegativeValues(t *testing.T) {
	negative := float64(-1)
	for _, cursor := range []*cursor{
		nil,
		{},
		{operationHandle: &hiveserver.TOperationHandle{HasResultSet: false}},
		{operationHandle: &hiveserver.TOperationHandle{HasResultSet: false, ModifiedRowCount: &negative}},
	} {
		if value := cursorAffectedRows(cursor); value != 0 {
			t.Fatalf("expected zero affected rows, got %d", value)
		}
	}
}

func TestOpenSessionRequestUsesLegacyCompatibleProtocol(t *testing.T) {
	configuration := &connectConfiguration{
		Username:          "admin",
		Password:          "secret",
		HiveConfiguration: map[string]string{"use:database": "default"},
	}
	request := newOpenSessionRequest(configuration)

	if request.ClientProtocol != hiveserver.TProtocolVersion_HIVE_CLI_SERVICE_PROTOCOL_V6 {
		t.Fatalf("unexpected HiveServer2 client protocol: %s", request.ClientProtocol)
	}
	if request.GetUsername() != configuration.Username || request.GetPassword() != configuration.Password {
		t.Fatalf("unexpected OpenSession credentials: %#v", request)
	}
	if request.Configuration["use:database"] != "default" {
		t.Fatalf("unexpected OpenSession configuration: %#v", request.Configuration)
	}
}
