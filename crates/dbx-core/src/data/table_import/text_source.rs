use std::fs::File;
use std::io::{self, Read};

use flate2::read::MultiGzDecoder;

pub(super) enum TextImportSource {
    Plain(CountedFile),
    Gzip(Box<MultiGzDecoder<CountedFile>>),
}

impl TextImportSource {
    pub(super) fn open(path: &str) -> Result<Self, String> {
        let file = CountedFile { file: File::open(path).map_err(|error| error.to_string())?, bytes_read: 0 };
        Ok(if is_gzip_text_source(path) { Self::Gzip(Box::new(MultiGzDecoder::new(file))) } else { Self::Plain(file) })
    }

    pub(super) fn open_after_bom(path: &str, bom_len: usize) -> Result<Self, String> {
        let mut reader = Self::open(path)?;
        reader.read_exact(&mut [0; 3][..bom_len]).map_err(|error| error.to_string())?;
        Ok(reader)
    }

    pub(super) fn bytes_read(&self) -> u64 {
        match self {
            Self::Plain(file) => file.bytes_read,
            Self::Gzip(decoder) => decoder.get_ref().bytes_read,
        }
    }
}

impl Read for TextImportSource {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        match self {
            Self::Plain(file) => file.read(buffer),
            Self::Gzip(decoder) => decoder.read(buffer),
        }
    }
}

pub(super) struct CountedFile {
    file: File,
    bytes_read: u64,
}

impl Read for CountedFile {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let read = self.file.read(buffer)?;
        self.bytes_read += read as u64;
        Ok(read)
    }
}

pub(super) fn is_gzip_text_source(path: &str) -> bool {
    std::path::Path::new(path).extension().is_some_and(|extension| extension.eq_ignore_ascii_case("gz"))
}

pub(super) fn read_text_prefix(reader: &mut impl Read) -> Result<Vec<u8>, String> {
    let mut prefix = Vec::with_capacity(3);
    reader.take(3).read_to_end(&mut prefix).map_err(|error| error.to_string())?;
    Ok(prefix)
}
