use serde_json::Value;
use std::fs::File;
use std::io::{self, Cursor, Read, Seek, SeekFrom, Write};

const PACKAGE_REL_NS: &str = "http://schemas.openxmlformats.org/package/2006/relationships";
const DOCUMENT_REL_NS: &str = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PIXEL_EMU: u32 = 9525;
const PADDING: u32 = 4;
// The smallest exported column is 10 Excel characters wide.
const MAX_WIDTH: u32 = 56;
const MAX_HEIGHT: u32 = 96;

pub(super) const WORKSHEET_DRAWING: &str = concat!(
    "<drawing xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\"",
    " r:id=\"rId1\"/>"
);

pub(super) struct Picture {
    pub(super) column: usize,
    row: usize,
    width: u32,
    pub(super) height: u32,
    bytes: u64,
}

/// The ZIP writer can write only one open part at a time. Stage the bytes of
/// the current sheet on disk while its rows are emitted, then drain the parts.
pub(super) struct SheetPictures {
    bytea_columns: Vec<usize>,
    staging: Option<File>,
    pictures: Vec<Picture>,
}

impl SheetPictures {
    pub(super) fn new(column_types: &[String], column_count: usize) -> Self {
        let bytea_columns = column_types
            .iter()
            .take(column_count)
            .enumerate()
            .filter_map(|(index, kind)| kind.trim().eq_ignore_ascii_case("bytea").then_some(index))
            .collect();
        Self { bytea_columns, staging: None, pictures: Vec::new() }
    }

    pub(super) fn record_row(&mut self, row: usize, values: &[Value]) -> io::Result<&[Picture]> {
        let start = self.pictures.len();
        for &column in &self.bytea_columns {
            let Some((bytes, width, height)) = values.get(column).and_then(Value::as_str).and_then(png_picture) else {
                continue;
            };
            let staging = match &mut self.staging {
                Some(file) => file,
                slot @ None => slot.insert(tempfile::tempfile()?),
            };
            staging.write_all(&bytes)?;
            self.pictures.push(Picture { column, row, width, height, bytes: bytes.len() as u64 });
        }
        Ok(&self.pictures[start..])
    }

    pub(super) fn has_pictures(&self) -> bool {
        !self.pictures.is_empty()
    }

    pub(super) fn write_parts<W: Write + Seek>(&mut self, zip: &mut zip::ZipWriter<W>, sheet: usize) -> io::Result<()> {
        let Some(mut staging) = self.staging.take() else {
            return Ok(());
        };
        staging.seek(SeekFrom::Start(0))?;
        let options = zip::write::SimpleFileOptions::default().large_file(true);
        for (index, picture) in self.pictures.iter().enumerate() {
            let id = index + 1;
            zip.start_file(format!("xl/media/image{sheet}_{id}.png"), options)?;
            let copied = io::copy(&mut (&mut staging).take(picture.bytes), zip)?;
            if copied != picture.bytes {
                return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "XLSX picture data was truncated"));
            }
        }

        zip.start_file(format!("xl/worksheets/_rels/sheet{sheet}.xml.rels"), options)?;
        write!(
            zip,
            "<Relationships xmlns=\"{PACKAGE_REL_NS}\"><Relationship Id=\"rId1\" Type=\"{DOCUMENT_REL_NS}/drawing\" Target=\"../drawings/drawing{sheet}.xml\"/></Relationships>"
        )?;

        zip.start_file(format!("xl/drawings/_rels/drawing{sheet}.xml.rels"), options)?;
        write!(zip, "<Relationships xmlns=\"{PACKAGE_REL_NS}\">")?;
        for id in 1..=self.pictures.len() {
            write!(
                zip,
                "<Relationship Id=\"rId{id}\" Type=\"{DOCUMENT_REL_NS}/image\" Target=\"../media/image{sheet}_{id}.png\"/>"
            )?;
        }
        zip.write_all(b"</Relationships>")?;

        zip.start_file(format!("xl/drawings/drawing{sheet}.xml"), options)?;
        write!(
            zip,
            concat!(
                "<xdr:wsDr xmlns:xdr=\"http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing\"",
                " xmlns:a=\"http://schemas.openxmlformats.org/drawingml/2006/main\" xmlns:r=\"{}\">"
            ),
            DOCUMENT_REL_NS
        )?;
        for (index, picture) in self.pictures.drain(..).enumerate() {
            write_anchor(zip, index + 1, &picture)?;
        }
        zip.write_all(b"</xdr:wsDr>")
    }
}

fn png_picture(value: &str) -> Option<(Vec<u8>, u32, u32)> {
    let hex = value.strip_prefix("0x").or_else(|| value.strip_prefix("\\x"))?;
    if !hex.get(..16)?.eq_ignore_ascii_case("89504e470d0a1a0a") {
        return None;
    }
    let bytes = hex::decode(hex).ok()?;
    let mut reader = png::Decoder::new(Cursor::new(&bytes)).read_info().ok()?;
    let (width, height) = reader.info().size();
    // Bound the validation work for highly compressed input, and consume the
    // rows because finish alone skips decoding the image payload.
    if reader.output_buffer_size()? > png::Limits::default().bytes {
        return None;
    }
    while reader.next_row().ok()?.is_some() {}
    reader.finish().ok()?;
    let scale = (f64::from(MAX_WIDTH) / f64::from(width)).min(f64::from(MAX_HEIGHT) / f64::from(height)).min(1.0);
    let width = (f64::from(width) * scale).round().max(1.0) as u32;
    let height = (f64::from(height) * scale).round().max(1.0) as u32;
    Some((bytes, width, height))
}

pub(super) fn picture_row_height(pictures: &[Picture]) -> Option<f64> {
    let height = pictures.iter().map(|picture| picture.height).max()?;
    Some((f64::from(height + PADDING * 2) * 0.75).max(15.0))
}

fn write_anchor(writer: &mut impl Write, id: usize, picture: &Picture) -> io::Result<()> {
    write!(
        writer,
        concat!(
            "<xdr:oneCellAnchor>",
            "<xdr:from><xdr:col>{column}</xdr:col><xdr:colOff>{offset}</xdr:colOff>",
            "<xdr:row>{row}</xdr:row><xdr:rowOff>{offset}</xdr:rowOff></xdr:from>",
            "<xdr:ext cx=\"{width}\" cy=\"{height}\"/>",
            "<xdr:pic><xdr:nvPicPr><xdr:cNvPr id=\"{id}\" name=\"Picture {id}\"/>",
            "<xdr:cNvPicPr><a:picLocks noChangeAspect=\"1\"/></xdr:cNvPicPr></xdr:nvPicPr>",
            "<xdr:blipFill><a:blip r:embed=\"rId{id}\"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill>",
            "<xdr:spPr><a:prstGeom prst=\"rect\"><a:avLst/></a:prstGeom></xdr:spPr></xdr:pic>",
            "<xdr:clientData/></xdr:oneCellAnchor>"
        ),
        id = id,
        column = picture.column,
        row = picture.row,
        offset = PADDING * PIXEL_EMU,
        width = picture.width * PIXEL_EMU,
        height = picture.height * PIXEL_EMU,
    )
}
