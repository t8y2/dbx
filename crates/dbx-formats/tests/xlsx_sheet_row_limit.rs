use dbx_formats::xlsx_export::{clamp_data_rows_to_sheet_limit, XLSX_MAX_DATA_ROWS};

#[test]
fn comment_header_row_keeps_sheets_within_excel_row_limit() {
    // (requested max, header rows, expected data rows per sheet)
    for (max, header_rows, expected) in
        [(XLSX_MAX_DATA_ROWS, 1, 1_048_575), (XLSX_MAX_DATA_ROWS, 2, 1_048_574), (1000, 2, 1000)]
    {
        assert_eq!(clamp_data_rows_to_sheet_limit(max, header_rows), expected);
    }
}
