use super::list_object_relations_sql;

/// openGauss 7 stores sequences with relkind 'z' / 'Z' instead of 'S' (#16212).
#[test]
fn list_objects_sql_treats_opengauss_sequence_relkinds_as_sequences() {
    for timestamps in [false, true] {
        let sql = list_object_relations_sql(timestamps);
        assert!(sql.contains("c.relkind IN ('r','v','m','f','p','S','z','Z')"));
        assert!(sql.contains("WHEN 'z' THEN 'SEQUENCE'"));
        assert!(sql.contains("WHEN 'Z' THEN 'SEQUENCE'"));
    }
}
