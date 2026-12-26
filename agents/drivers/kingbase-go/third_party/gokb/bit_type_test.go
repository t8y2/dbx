package gokb

import (
	"bytes"
	"encoding/binary"
	"testing"

	"gitea.com/kingbase/gokb/oid"
)

func TestBitRowDescriptionUsesConnectionLocalOID(t *testing.T) {
	// Parse an actual RowDescription layout with no source table or attribute.
	// The two fields carry the same width; only the protocol type OID differs.
	for _, id := range []uint32{7915, 62001} {
		var buf bytes.Buffer
		write := func(value any) {
			if err := binary.Write(&buf, binary.BigEndian, value); err != nil {
				t.Fatal(err)
			}
		}
		write(int16(2))
		for _, typ := range []uint32{uint32(oid.T_bit), id} {
			buf.WriteString("flag\x00")
			write(uint32(0))
			write(int16(0))
			write(typ)
			write(int16(-1))
			write(int32(1))
			write(int16(0))
		}
		data := readBuf(buf.Bytes())
		r := &rows{cn: &conn{}, rowsHeader: parsePortalRowDescribe(&data)}
		r.cn.SetSysBitOID(id)
		if r.ColumnTypeDatabaseTypeName(0) != "BIT" || r.ColumnTypeDatabaseTypeName(1) != "sys.bit" {
			t.Fatalf("wrong types for %d: %q / %q", id, r.ColumnTypeDatabaseTypeName(0), r.ColumnTypeDatabaseTypeName(1))
		}
		other := &rows{cn: &conn{}, rowsHeader: r.rowsHeader}
		if other.ColumnTypeDatabaseTypeName(1) == "sys.bit" {
			t.Fatal("compatibility type leaked to another connection")
		}
	}
}
