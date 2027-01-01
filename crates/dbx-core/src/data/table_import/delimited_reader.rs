use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Read};

pub(super) enum DelimitedReader<R: Read> {
    Single(csv::Reader<R>),
    Multi(MultiDelimiterReader<R>),
}

impl<R: Read> DelimitedReader<R> {
    pub(super) fn new(input: R, delimiter: &[u8], row_delimiter: Option<&[u8]>) -> Self {
        if delimiter.len() <= 1 && row_delimiter.is_none() {
            let byte = delimiter.first().copied().unwrap_or(b',');
            return Self::Single(
                csv::ReaderBuilder::new().delimiter(byte).has_headers(false).flexible(true).from_reader(input),
            );
        }
        Self::Multi(MultiDelimiterReader {
            input: BufReader::new(input),
            delimiter: delimiter.to_vec(),
            row_delimiter: row_delimiter.map(<[u8]>::to_vec),
            pending: VecDeque::new(),
            field: Vec::new(),
        })
    }

    pub(super) fn get_ref(&self) -> &R {
        match self {
            Self::Single(reader) => reader.get_ref(),
            Self::Multi(reader) => reader.input.get_ref(),
        }
    }

    pub(super) fn read_record(&mut self, record: &mut csv::StringRecord) -> Result<bool, String> {
        match self {
            Self::Single(reader) => reader.read_record(record).map_err(|error| error.to_string()),
            Self::Multi(reader) => reader.read_record(record),
        }
    }
}

impl<R: Read> From<csv::Reader<R>> for DelimitedReader<R> {
    fn from(reader: csv::Reader<R>) -> Self {
        Self::Single(reader)
    }
}

#[derive(Clone, Copy)]
enum FieldState {
    Start,
    Unquoted,
    Quoted,
    AfterQuote,
}

#[derive(Clone, Copy)]
enum Separator {
    Column,
    Row,
}

pub(super) struct MultiDelimiterReader<R> {
    input: BufReader<R>,
    delimiter: Vec<u8>,
    row_delimiter: Option<Vec<u8>>,
    pending: VecDeque<u8>,
    field: Vec<u8>,
}

impl<R: Read> MultiDelimiterReader<R> {
    fn read_record(&mut self, record: &mut csv::StringRecord) -> Result<bool, String> {
        record.clear();
        self.field.clear();
        let mut state = FieldState::Start;
        while let Some(byte) = self.next_byte()? {
            match (state, byte) {
                (FieldState::Quoted, b'"') => state = FieldState::AfterQuote,
                (FieldState::Quoted, _) => self.field.push(byte),
                (FieldState::AfterQuote, b'"') => {
                    self.field.push(byte);
                    state = FieldState::Quoted;
                }
                (FieldState::Start, b'"') => state = FieldState::Quoted,
                _ => match self.consume_separator(byte)? {
                    Some(Separator::Row) => {
                        // Match csv::Reader by skipping empty records.
                        if !record.is_empty() || !matches!(state, FieldState::Start) {
                            self.finish_field(record)?;
                            return Ok(true);
                        }
                    }
                    Some(Separator::Column) => {
                        self.finish_field(record)?;
                        state = FieldState::Start;
                    }
                    None => {
                        self.field.push(byte);
                        state = FieldState::Unquoted;
                    }
                },
            }
        }
        if record.is_empty() && matches!(state, FieldState::Start) {
            return Ok(false);
        }
        self.finish_field(record)?;
        Ok(true)
    }

    fn consume_separator(&mut self, byte: u8) -> Result<Option<Separator>, String> {
        if self.row_delimiter.is_none() && matches!(byte, b'\r' | b'\n') {
            return Ok(Some(Separator::Row));
        }

        let row = self.row_delimiter.as_deref().unwrap_or_default();
        let mut separators = [(Separator::Row, row), (Separator::Column, self.delimiter.as_slice())];
        // A row delimiter can extend a column delimiter, for example "|" and "|\n".
        // The longer match takes precedence when the two share a prefix.
        if row.len() < self.delimiter.len() {
            separators.swap(0, 1);
        }
        for (separator, delimiter) in separators {
            if consume_delimiter(&mut self.input, &mut self.pending, byte, delimiter)? {
                return Ok(Some(separator));
            }
        }
        Ok(None)
    }

    fn finish_field(&mut self, record: &mut csv::StringRecord) -> Result<(), String> {
        record.push_field(std::str::from_utf8(&self.field).map_err(|error| error.to_string())?);
        self.field.clear();
        Ok(())
    }

    fn next_byte(&mut self) -> Result<Option<u8>, String> {
        match self.pending.pop_front() {
            Some(byte) => Ok(Some(byte)),
            None => read_byte(&mut self.input),
        }
    }
}

fn consume_delimiter(
    input: &mut impl BufRead,
    pending: &mut VecDeque<u8>,
    first: u8,
    delimiter: &[u8],
) -> Result<bool, String> {
    let Some((&start, rest)) = delimiter.split_first() else {
        return Ok(false);
    };
    if first != start {
        return Ok(false);
    }
    // Keep lookahead after a partial match so a second separator can reuse it.
    for (index, expected) in rest.iter().enumerate() {
        if pending.len() == index {
            let Some(byte) = read_byte(input)? else {
                return Ok(false);
            };
            pending.push_back(byte);
        }
        if pending[index] != *expected {
            return Ok(false);
        }
    }
    pending.drain(..rest.len());
    Ok(true)
}

fn read_byte(input: &mut impl BufRead) -> Result<Option<u8>, String> {
    let byte = input.fill_buf().map_err(|error| error.to_string())?.first().copied();
    if byte.is_some() {
        input.consume(1);
    }
    Ok(byte)
}
