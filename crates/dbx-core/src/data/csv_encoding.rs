use serde::{Deserialize, Serialize};
use std::io::{self, Write};

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum CsvEncoding {
    #[default]
    Utf8Bom,
    Utf8,
    Gbk,
}

impl CsvEncoding {
    pub fn resolve(encoding: Option<Self>, without_bom: bool) -> Self {
        encoding.unwrap_or(if without_bom { Self::Utf8 } else { Self::Utf8Bom })
    }

    pub fn mime_type(self) -> &'static str {
        match self {
            Self::Gbk => "text/csv; charset=gbk",
            _ => "text/csv; charset=utf-8",
        }
    }

    pub fn writer<W: Write>(self, mut inner: W) -> Result<CsvWriter<W>, String> {
        if self == Self::Utf8Bom {
            inner.write_all(b"\xEF\xBB\xBF").map_err(|e| format!("Failed to write BOM: {e}"))?;
        }
        Ok(CsvWriter { inner, gbk: (self == Self::Gbk).then(|| Vec::with_capacity(CHUNK_SIZE)) })
    }
}

const CHUNK_SIZE: usize = 16 * 1024;

/// CSV 格式化和转义始终在 UTF-8 下进行，只在写出时转码。调用方须在提交文件前 flush。
pub struct CsvWriter<W> {
    inner: W,
    gbk: Option<Vec<u8>>,
}

// 大字段转义可能逐字节写入，保留块尾尚未收齐的 UTF-8 字符。
fn write_gbk_chunk(inner: &mut impl Write, bytes: &mut Vec<u8>, last: bool) -> io::Result<()> {
    let text = match std::str::from_utf8(bytes) {
        Ok(text) => text,
        Err(error) if !last && error.error_len().is_none() => {
            std::str::from_utf8(&bytes[..error.valid_up_to()]).expect("valid UTF-8 prefix")
        }
        Err(error) => return Err(io::Error::new(io::ErrorKind::InvalidData, error)),
    };
    let encoded = crate::sql::encode_gbk_strict(text).ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            "CSV contains characters not supported by GBK. Export as UTF-8 instead.",
        )
    })?;
    inner.write_all(&encoded)?;
    let consumed = text.len();
    bytes.drain(..consumed);
    Ok(())
}

impl<W: Write> Write for CsvWriter<W> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        let Some(buffer) = &mut self.gbk else { return self.inner.write(bytes) };
        if buffer.len() == CHUNK_SIZE {
            write_gbk_chunk(&mut self.inner, buffer, false)?;
        }
        let count = bytes.len().min(CHUNK_SIZE - buffer.len());
        buffer.extend_from_slice(&bytes[..count]);
        Ok(count)
    }

    fn flush(&mut self) -> io::Result<()> {
        if let Some(buffer) = &mut self.gbk {
            write_gbk_chunk(&mut self.inner, buffer, true)?;
        }
        self.inner.flush()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn csv_encoding_respects_legacy_defaults_and_explicit_choices() {
        for (encoding, legacy, prefix) in [
            (None, false, "\u{FEFF}"),
            (None, true, ""),
            (Some(CsvEncoding::Utf8), false, ""),
            (Some(CsvEncoding::Utf8Bom), true, "\u{FEFF}"),
        ] {
            let mut bytes = Vec::new();
            let mut writer = CsvEncoding::resolve(encoding, legacy).writer(&mut bytes).unwrap();
            writer.write_all("列".as_bytes()).unwrap();
            writer.flush().unwrap();
            writer.write_all("\n中文😀".as_bytes()).unwrap();
            writer.flush().unwrap();
            assert_eq!(bytes, format!("{prefix}列\n中文😀").as_bytes());
        }
    }

    #[test]
    fn csv_encoding_gbk_handles_split_characters_and_rejects_loss() {
        let mut bytes = Vec::new();
        let mut writer = CsvEncoding::Gbk.writer(&mut bytes).unwrap();
        writer.write_all(&vec![b'x'; CHUNK_SIZE - 1]).unwrap();
        for byte in "中文".bytes() {
            writer.write_all(&[byte]).unwrap();
        }
        writer.flush().unwrap();
        assert_eq!(&bytes[CHUNK_SIZE - 1..], b"\xD6\xD0\xCE\xC4");
        for invalid in ["😀".as_bytes(), &[0xe4], &[0xff]] {
            let mut writer = CsvEncoding::Gbk.writer(io::sink()).unwrap();
            writer.write_all(invalid).unwrap();
            assert_eq!(writer.flush().unwrap_err().kind(), io::ErrorKind::InvalidData);
        }
    }
}
