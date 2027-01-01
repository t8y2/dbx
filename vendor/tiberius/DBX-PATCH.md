# DBX tiberius patch

This directory vendors `tiberius` 0.12.3 from crates.io. The source package is
identified by the checksum
`a1446cb4198848d1562301a3340424b4f425ef79f35ef9ee034769a9dd92c10d` and the
upstream release tag points to commit
`0e2897a276166503ba78fe3e1cee501e9a034021`.

DBX changes SQL Server column-data decoding and MONEY/SMALLMONEY column metadata:

- NCHAR, NVARCHAR, and NTEXT row values replace unpaired UTF-16 surrogates with
  U+FFFD, matching the Microsoft JDBC driver's observable behavior.
- CHAR, VARCHAR, and TEXT row values under a non-Unicode collation decode
  lossily: byte sequences that are invalid in the column's collation become
  U+FFFD instead of failing the whole result set, following the JDBC driver's
  REPLACE policy. The lossy decoder does no BOM handling, so bytes that merely
  look like a UTF-8 BOM (e.g. under GB18030) stay ordinary collation data.
- Odd byte lengths remain protocol errors, including an explicit NTEXT guard
  that prevents truncating a trailing byte and desynchronizing the TDS stream.
- Metadata, environment tokens, and other protocol strings retain upstream's
  strict behavior.
- MONEY and SMALLMONEY values are returned as `ColumnData::Numeric` with scale 4
  instead of `F64`/`F32`, which rounded large amounts (922337203685477.5807
  read back as 922337203685477.6). Nullable MONEY metadata uses the declared
  wire width to distinguish SMALLMONEY from MONEY.

The regression tests in `src/tds/codec/column_data.rs` exercise the decoder
with raw TDS value frames. The upstream integration fixtures are omitted from
this minimal vendor copy because the crates.io manifest does not include their
repository-only `runtimes-macro` dependency; library unit tests remain enabled.
Upstream tracks the same failure in
<https://github.com/prisma/tiberius/issues/325>. Remove this patch after an
equivalent fix is released upstream.
