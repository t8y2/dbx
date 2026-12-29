//! Parse Excel workbooks into bounded tabular text for AI chat attachments.
//!
//! Issue #17801: AI chat can attach `.xlsx` / `.xls`. Cell values, sheet names,
//! and headers are serialized as TSV. Embedded pictures are marked in the grid
//! and, when possible, returned as image payloads attributed to their source
//! sheet. Charts and other drawings are detected and noted; they are not
//! rendered.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt;
use std::fs::File;
use std::io::{Cursor, Read};
use std::ops::ControlFlow;
use std::path::Path;

use base64::Engine;
use calamine::{open_workbook_from_rs, DataRef, Reader, Xlsx, XlsxError};
use quick_xml::events::{BytesStart, Event};
use quick_xml::Reader as XmlReader;
use serde::{Deserialize, Serialize};
use zip::result::ZipError;

use super::xls_reader::BoundedXlsWorkbook;
use crate::table_import::xlsx_cell_ref_label_cow;

pub const AI_EXCEL_ATTACHMENT_MAX_BYTES: u64 = 20 * 1024 * 1024;
pub const AI_EXCEL_ATTACHMENT_MAX_SHEETS: usize = 32;
pub const AI_EXCEL_ATTACHMENT_MAX_ROWS_PER_SHEET: usize = 2_000;
pub const AI_EXCEL_ATTACHMENT_MAX_COLS: usize = 64;
pub const AI_EXCEL_ATTACHMENT_MAX_IMAGES: usize = 4;
pub const AI_EXCEL_ATTACHMENT_MAX_IMAGE_BYTES: usize = 5 * 1024 * 1024;
pub const AI_EXCEL_ATTACHMENT_MAX_IMAGE_TOTAL_BYTES: usize = 12 * 1024 * 1024;
pub const AI_EXCEL_IMAGE_CELL_MARKER: &str = "[image]";
pub const AI_EXCEL_ATTACHMENT_MAX_CHARS: usize = 32_000;

const AI_EXCEL_DRAWING_MAX_BYTES: usize = 2 * 1024 * 1024;
const AI_EXCEL_ZIP_MAX_ENTRIES: usize = 4_096;
const AI_EXCEL_ZIP_MAX_TOTAL_UNCOMPRESSED_BYTES: u64 = 128 * 1024 * 1024;
const AI_EXCEL_ZIP_MAX_CRITICAL_XML_BYTES: u64 = 32 * 1024 * 1024;
const AI_EXCEL_MAX_VISITED_CELLS_PER_SHEET: usize = 256_000;
const AI_EXCEL_MAX_PICTURE_ANCHORS_PER_DRAWING: usize = 4_096;

const ZIP_MAGIC: &[u8] = b"PK";
const OLE_MAGIC: &[u8] = &[0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AiExcelAttachmentError {
    MissingData,
    NotAFile,
    TooLarge { size_bytes: u64 },
    UnsupportedType,
    UnreadableOrPasswordProtected,
    EmptyWorkbook,
    ParseFailed(String),
    Io(String),
}

impl fmt::Display for AiExcelAttachmentError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingData => write!(f, "Excel attachment is missing file data"),
            Self::NotAFile => write!(f, "Excel attachment must be a file"),
            Self::TooLarge { size_bytes } => write!(
                f,
                "Excel attachments must be {} MB or smaller (got {size_bytes} bytes)",
                AI_EXCEL_ATTACHMENT_MAX_BYTES / (1024 * 1024)
            ),
            Self::UnsupportedType => write!(f, "Unsupported Excel attachment type"),
            Self::UnreadableOrPasswordProtected => {
                write!(f, "The Excel workbook is unreadable or password-protected")
            }
            Self::EmptyWorkbook => write!(f, "The Excel workbook is empty"),
            Self::ParseFailed(message) | Self::Io(message) => write!(f, "{message}"),
        }
    }
}

impl std::error::Error for AiExcelAttachmentError {}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiExcelAttachmentImage {
    pub name: String,
    pub media_type: String,
    pub data: String,
    pub size_bytes: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sheet_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiExcelAttachmentParse {
    pub name: String,
    pub content: String,
    pub truncated: bool,
    pub size_bytes: u64,
    pub sheet_names: Vec<String>,
    pub has_pictures: bool,
    pub picture_count: usize,
    pub has_charts: bool,
    pub images: Vec<AiExcelAttachmentImage>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiExcelAttachmentParseRequest {
    pub name: String,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub bytes: Option<Vec<u8>>,
    pub max_chars: usize,
}

pub fn parse_ai_excel_attachment(
    request: &AiExcelAttachmentParseRequest,
) -> Result<AiExcelAttachmentParse, AiExcelAttachmentError> {
    let name = basename(&request.name);
    if let Some(path) = request.path.as_deref().filter(|path| !path.trim().is_empty()) {
        return parse_ai_excel_attachment_path(path, &name, request.max_chars);
    }
    let bytes = request.bytes.as_deref().ok_or(AiExcelAttachmentError::MissingData)?;
    parse_ai_excel_attachment_bytes(&name, bytes, request.max_chars)
}

pub fn parse_ai_excel_attachment_path(
    path: &str,
    name: &str,
    max_chars: usize,
) -> Result<AiExcelAttachmentParse, AiExcelAttachmentError> {
    let path = Path::new(path);
    let metadata = std::fs::metadata(path)
        .map_err(|_| AiExcelAttachmentError::Io("Could not read the Excel attachment".to_string()))?;
    if !metadata.is_file() {
        return Err(AiExcelAttachmentError::NotAFile);
    }
    if metadata.len() > AI_EXCEL_ATTACHMENT_MAX_BYTES {
        return Err(AiExcelAttachmentError::TooLarge { size_bytes: metadata.len() });
    }

    let file =
        File::open(path).map_err(|_| AiExcelAttachmentError::Io("Could not read the Excel attachment".to_string()))?;
    let mut bytes = Vec::with_capacity(metadata.len().min(AI_EXCEL_ATTACHMENT_MAX_BYTES) as usize);
    file.take(AI_EXCEL_ATTACHMENT_MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| AiExcelAttachmentError::Io("Could not read the Excel attachment".to_string()))?;
    if bytes.len() as u64 > AI_EXCEL_ATTACHMENT_MAX_BYTES {
        return Err(AiExcelAttachmentError::TooLarge { size_bytes: bytes.len() as u64 });
    }

    let extension = excel_extension(name)
        .or_else(|| excel_extension(&path.to_string_lossy()))
        .ok_or(AiExcelAttachmentError::UnsupportedType)?;
    parse_ai_excel_bytes_with_extension(extension, name, &bytes, max_chars)
}

pub fn parse_ai_excel_attachment_bytes(
    name: &str,
    bytes: &[u8],
    max_chars: usize,
) -> Result<AiExcelAttachmentParse, AiExcelAttachmentError> {
    if bytes.len() as u64 > AI_EXCEL_ATTACHMENT_MAX_BYTES {
        return Err(AiExcelAttachmentError::TooLarge { size_bytes: bytes.len() as u64 });
    }
    let extension = excel_extension(name).ok_or(AiExcelAttachmentError::UnsupportedType)?;
    parse_ai_excel_bytes_with_extension(extension, name, bytes, max_chars)
}

fn parse_ai_excel_bytes_with_extension(
    extension: &str,
    name: &str,
    bytes: &[u8],
    max_chars: usize,
) -> Result<AiExcelAttachmentParse, AiExcelAttachmentError> {
    validate_magic(extension, bytes)?;
    let size_bytes = bytes.len() as u64;
    let max_chars = max_chars.clamp(1, AI_EXCEL_ATTACHMENT_MAX_CHARS);

    if extension == "xlsx" {
        let media_index = inspect_xlsx_media_index(bytes)?;
        let workbook: Xlsx<Cursor<&[u8]>> = open_workbook_from_rs(Cursor::new(bytes))
            .map_err(|_| AiExcelAttachmentError::ParseFailed("Could not parse the Excel workbook".to_string()))?;
        let sheet_names = workbook.sheet_names().to_vec();
        let mut source = XlsxWorkbookSource { workbook, media_index };
        serialize_workbook(name, size_bytes, sheet_names, max_chars, &mut source)
    } else {
        let workbook = BoundedXlsWorkbook::open(bytes)?;
        let sheet_names = workbook.sheet_names();
        let mut source = XlsWorkbookSource { workbook };
        serialize_workbook(name, size_bytes, sheet_names, max_chars, &mut source)
    }
}

// ---------------------------------------------------------------------------
// Unified bounded sheet collector (shared by `.xlsx` and `.xls` streaming)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq)]
struct CellEntry {
    text: String,
    utf16_len: usize,
    /// Preserves TSV quoting even if a tab/newline/quote occurred after the
    /// UTF-16 truncation cut point.
    force_quote: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct SheetCell {
    text: String,
    force_quote: bool,
}

struct SheetGrid {
    rows: Vec<Vec<SheetCell>>,
    has_text: bool,
    truncated: bool,
}

struct BoundedSheetCollector {
    body_budget: usize,
    origin_row: Option<usize>,
    origin_col: Option<usize>,
    max_row: Option<usize>,
    rows: BTreeMap<usize, BTreeMap<usize, CellEntry>>,
    cell_units: usize,
    visited_cells: usize,
    has_text: bool,
    truncated: bool,
}

impl BoundedSheetCollector {
    fn new(body_budget: usize) -> Self {
        Self {
            body_budget,
            origin_row: None,
            origin_col: None,
            max_row: None,
            rows: BTreeMap::new(),
            cell_units: 0,
            visited_cells: 0,
            has_text: false,
            truncated: false,
        }
    }

    fn push(&mut self, row: usize, col: usize, cell: &DataRef<'_>) -> ControlFlow<()> {
        self.visited_cells += 1;
        if self.visited_cells > AI_EXCEL_MAX_VISITED_CELLS_PER_SHEET {
            self.truncated = true;
            return ControlFlow::Break(());
        }
        if matches!(cell, DataRef::Empty) {
            return ControlFlow::Continue(());
        }

        let cow = xlsx_cell_ref_label_cow(cell);
        if cow.is_empty() {
            return ControlFlow::Continue(());
        }
        let is_non_whitespace = !cow.trim().is_empty();

        // When no UTF-16 budget remains for sheet body text, perform a
        // zero-allocation scan only until the first non-whitespace cell so
        // non-empty sheets are never misclassified as EmptyWorkbook.
        if self.body_budget == 0 {
            if is_non_whitespace {
                self.has_text = true;
                self.truncated = true;
                return ControlFlow::Break(());
            }
            return ControlFlow::Continue(());
        }

        let origin_row = match self.origin_row {
            None => {
                self.origin_row = Some(row);
                row
            }
            Some(prev) if row < prev => {
                self.origin_row = Some(row);
                self.evict_out_of_window();
                row
            }
            Some(prev) => {
                if row.saturating_sub(prev) >= AI_EXCEL_ATTACHMENT_MAX_ROWS_PER_SHEET {
                    self.truncated = true;
                    return ControlFlow::Break(());
                }
                if self.has_text && row.saturating_sub(prev) >= self.body_budget {
                    self.truncated = true;
                    return ControlFlow::Break(());
                }
                prev
            }
        };

        let origin_col = match self.origin_col {
            None => {
                self.origin_col = Some(col);
                col
            }
            Some(prev) if col < prev => {
                self.origin_col = Some(col);
                self.evict_out_of_window();
                col
            }
            Some(prev) => {
                if col.saturating_sub(prev) >= AI_EXCEL_ATTACHMENT_MAX_COLS {
                    self.truncated = true;
                    return ControlFlow::Continue(());
                }
                prev
            }
        };

        if row.saturating_sub(origin_row) >= AI_EXCEL_ATTACHMENT_MAX_ROWS_PER_SHEET {
            self.truncated = true;
            return ControlFlow::Break(());
        }
        if col.saturating_sub(origin_col) >= AI_EXCEL_ATTACHMENT_MAX_COLS {
            self.truncated = true;
            return ControlFlow::Continue(());
        }

        if is_non_whitespace {
            self.has_text = true;
        }

        let existing_units = self.rows.get(&row).and_then(|r| r.get(&col)).map_or(0, |e| e.utf16_len);
        let effective_cell_units = self.cell_units.saturating_sub(existing_units);
        let new_max_row = self.max_row.map_or(row, |prev| prev.max(row));
        let row_span_units = new_max_row.saturating_sub(origin_row).saturating_add(1);
        let base_units = row_span_units.saturating_add(effective_cell_units);

        if base_units >= self.body_budget {
            self.truncated = true;
            return ControlFlow::Break(());
        }

        let rem = self.body_budget - base_units;
        let (prefix_end_byte, kept_units, exceeds_rem) = prefix_utf16_slice(&cow, rem.saturating_add(1));

        if exceeds_rem {
            let force_quote = cow.contains(['\t', '\n', '\r', '"']);
            let text = cow[..prefix_end_byte].to_string();
            self.insert_cell(row, col, CellEntry { text, utf16_len: kept_units, force_quote });
            self.truncated = true;
            return ControlFlow::Break(());
        }

        let force_quote = cow.contains(['\t', '\n', '\r', '"']);
        let text = cow.into_owned();
        self.insert_cell(row, col, CellEntry { text, utf16_len: kept_units, force_quote });

        if self.min_body_units() > self.body_budget {
            self.truncated = true;
            return ControlFlow::Break(());
        }
        ControlFlow::Continue(())
    }

    fn insert_cell(&mut self, row: usize, col: usize, entry: CellEntry) {
        let added = entry.utf16_len;
        let row_map = self.rows.entry(row).or_default();
        if let Some(old) = row_map.insert(col, entry) {
            self.cell_units = self.cell_units.saturating_sub(old.utf16_len);
        }
        self.cell_units = self.cell_units.saturating_add(added);
        self.max_row = Some(self.max_row.map_or(row, |prev| prev.max(row)));
    }

    fn evict_out_of_window(&mut self) {
        let row_limit = self.origin_row.map(|r| r.saturating_add(AI_EXCEL_ATTACHMENT_MAX_ROWS_PER_SHEET));
        let col_limit = self.origin_col.map(|c| c.saturating_add(AI_EXCEL_ATTACHMENT_MAX_COLS));

        if let Some(max_r) = row_limit {
            let dropped_rows = self.rows.split_off(&max_r);
            if !dropped_rows.is_empty() {
                self.truncated = true;
                for (_, cols) in dropped_rows {
                    for (_, entry) in cols {
                        self.cell_units = self.cell_units.saturating_sub(entry.utf16_len);
                    }
                }
            }
        }

        if let Some(max_c) = col_limit {
            let mut empty_rows = Vec::new();
            for (&r, cols) in &mut self.rows {
                let dropped_cols = cols.split_off(&max_c);
                if !dropped_cols.is_empty() {
                    self.truncated = true;
                    for (_, entry) in dropped_cols {
                        self.cell_units = self.cell_units.saturating_sub(entry.utf16_len);
                    }
                }
                if cols.is_empty() {
                    empty_rows.push(r);
                }
            }
            for r in empty_rows {
                self.rows.remove(&r);
            }
        }

        self.max_row = self.rows.keys().next_back().copied();
    }

    fn min_body_units(&self) -> usize {
        let row_span = match (self.origin_row, self.max_row) {
            (Some(origin), Some(max)) => max.saturating_sub(origin).saturating_add(1),
            _ => 0,
        };
        row_span.saturating_add(self.cell_units)
    }

    fn finalize(self, picture_cells: &HashSet<(usize, usize)>) -> SheetGrid {
        let mut cells = Vec::new();
        for (r, cols) in self.rows {
            for (c, entry) in cols {
                cells.push((r, c, SheetCell { text: entry.text, force_quote: entry.force_quote }));
            }
        }
        let max_rows = if self.body_budget == 0 {
            0
        } else {
            AI_EXCEL_ATTACHMENT_MAX_ROWS_PER_SHEET.min(self.body_budget.saturating_add(1))
        };
        let mut grid = assemble_sheet_grid_bounded(cells, picture_cells, self.truncated, max_rows);
        grid.has_text |= self.has_text;
        grid
    }
}

fn assemble_sheet_grid_bounded(
    cells: Vec<(usize, usize, SheetCell)>,
    picture_cells: &HashSet<(usize, usize)>,
    mut truncated: bool,
    max_rows: usize,
) -> SheetGrid {
    let min_data_row = cells.iter().map(|(r, _, _)| *r).min();
    let min_data_col = cells.iter().map(|(_, c, _)| *c).min();
    let min_pic_row = picture_cells.iter().map(|&(r, _)| r).min();
    let min_pic_col = picture_cells.iter().map(|&(_, c)| c).min();

    let origin_row = match (min_data_row, min_pic_row) {
        (Some(dr), Some(pr)) if pr < dr && dr - pr < AI_EXCEL_ATTACHMENT_MAX_ROWS_PER_SHEET => pr,
        (Some(dr), _) => dr,
        (None, Some(pr)) => pr,
        (None, None) => return SheetGrid { rows: Vec::new(), has_text: false, truncated },
    };
    let origin_col = match (min_data_col, min_pic_col) {
        (Some(dc), Some(pc)) if pc < dc && dc - pc < AI_EXCEL_ATTACHMENT_MAX_COLS => pc,
        (Some(dc), _) => dc,
        (None, Some(pc)) => pc,
        (None, None) => 0,
    };

    let row_cap = max_rows.min(AI_EXCEL_ATTACHMENT_MAX_ROWS_PER_SHEET);
    let mut row_map: HashMap<usize, Vec<SheetCell>> = HashMap::new();
    let mut max_row_offset: Option<usize> = None;
    let mut max_col_offset: usize = 0;
    let mut has_text = false;

    for (row, col, cell) in cells {
        if row < origin_row || col < origin_col {
            truncated = true;
            continue;
        }
        let row_offset = row - origin_row;
        let col_offset = col - origin_col;
        if row_offset >= row_cap || col_offset >= AI_EXCEL_ATTACHMENT_MAX_COLS {
            truncated = true;
            continue;
        }
        if !cell.text.trim().is_empty() {
            has_text = true;
        }
        let entry = row_map.entry(row_offset).or_default();
        if entry.len() <= col_offset {
            entry.resize(col_offset + 1, SheetCell::default());
        }
        entry[col_offset] = cell;
        max_row_offset = Some(max_row_offset.map_or(row_offset, |prev| prev.max(row_offset)));
        max_col_offset = max_col_offset.max(col_offset);
    }

    let mut sorted_pics: Vec<(usize, usize)> = picture_cells.iter().copied().collect();
    sorted_pics.sort_unstable();
    for (picture_row, picture_col) in sorted_pics {
        if picture_row < origin_row || picture_col < origin_col {
            truncated = true;
            continue;
        }
        let row_offset = picture_row - origin_row;
        let col_offset = picture_col - origin_col;
        if row_offset >= row_cap || col_offset >= AI_EXCEL_ATTACHMENT_MAX_COLS {
            truncated = true;
            continue;
        }
        let entry = row_map.entry(row_offset).or_default();
        if entry.len() <= col_offset {
            entry.resize(col_offset + 1, SheetCell::default());
        }
        entry[col_offset].text = mark_picture_cell(&entry[col_offset].text);
        has_text = true;
        max_row_offset = Some(max_row_offset.map_or(row_offset, |prev| prev.max(row_offset)));
        max_col_offset = max_col_offset.max(col_offset);
    }

    let Some(last_row) = max_row_offset else {
        return SheetGrid { rows: Vec::new(), has_text, truncated };
    };
    let width = max_col_offset + 1;
    let mut rows = Vec::with_capacity(last_row + 1);
    for row_idx in 0..=last_row {
        let mut row = row_map.remove(&row_idx).unwrap_or_default();
        if row.len() < width {
            row.resize(width, SheetCell::default());
        }
        rows.push(row);
    }

    SheetGrid { rows, has_text, truncated }
}

// ---------------------------------------------------------------------------
// Workbook source abstraction & serialization
// ---------------------------------------------------------------------------

#[derive(Default)]
struct ResolvedMedia {
    picture_count: usize,
    omitted_image_count: usize,
    has_charts: bool,
    images: Vec<AiExcelAttachmentImage>,
}

trait WorkbookSource {
    fn read_sheet(
        &mut self,
        sheet_index: usize,
        sheet_name: &str,
        allowed_chars: usize,
    ) -> Result<SheetGrid, AiExcelAttachmentError>;

    fn resolve_media(&mut self, included_sheets: &[(usize, String)]) -> ResolvedMedia;
}

struct XlsxWorkbookSource<'a> {
    workbook: Xlsx<Cursor<&'a [u8]>>,
    media_index: XlsxMediaIndex<'a>,
}

impl WorkbookSource for XlsxWorkbookSource<'_> {
    fn read_sheet(
        &mut self,
        sheet_index: usize,
        sheet_name: &str,
        allowed_chars: usize,
    ) -> Result<SheetGrid, AiExcelAttachmentError> {
        let header_units = utf16_len("Sheet: ") + utf16_len(sheet_name);
        let body_budget = allowed_chars.saturating_sub(header_units);
        let mut collector = BoundedSheetCollector::new(body_budget);

        match self.workbook.worksheet_cells_reader(sheet_name) {
            Ok(mut reader) => {
                while let Some(cell) = reader
                    .next_cell()
                    .map_err(|_| AiExcelAttachmentError::ParseFailed(format!("Could not read sheet {sheet_name}")))?
                {
                    let (row_u32, col_u32) = cell.get_position();
                    if collector.push(row_u32 as usize, col_u32 as usize, cell.get_value()).is_break() {
                        break;
                    }
                }
            }
            Err(XlsxError::NotAWorksheet(_)) => {}
            Err(_) => {
                return Err(AiExcelAttachmentError::ParseFailed(format!("Could not read sheet {sheet_name}")));
            }
        }

        let empty_pics = HashSet::new();
        let picture_cells = self.media_index.per_sheet.get(&sheet_index).map_or(&empty_pics, |p| &p.picture_cells);
        Ok(collector.finalize(picture_cells))
    }

    fn resolve_media(&mut self, included_sheets: &[(usize, String)]) -> ResolvedMedia {
        self.media_index.extract_for_sheets(included_sheets)
    }
}

struct XlsWorkbookSource {
    workbook: BoundedXlsWorkbook,
}

impl WorkbookSource for XlsWorkbookSource {
    fn read_sheet(
        &mut self,
        sheet_index: usize,
        sheet_name: &str,
        allowed_chars: usize,
    ) -> Result<SheetGrid, AiExcelAttachmentError> {
        let header_units = utf16_len("Sheet: ") + utf16_len(sheet_name);
        let body_budget = allowed_chars.saturating_sub(header_units);
        let mut collector = BoundedSheetCollector::new(body_budget);

        self.workbook.stream_sheet_cells(sheet_index, |row, col, cell| collector.push(row, col, cell));

        let empty_pics = HashSet::new();
        Ok(collector.finalize(&empty_pics))
    }

    fn resolve_media(&mut self, _included_sheets: &[(usize, String)]) -> ResolvedMedia {
        ResolvedMedia { has_charts: self.workbook.has_charts, ..ResolvedMedia::default() }
    }
}

struct SheetSection {
    sheet_index: usize,
    sheet_name: String,
    text: String,
}

fn joined_sections_utf16_len(sections: &[SheetSection]) -> usize {
    sections.iter().map(|s| utf16_len(&s.text)).sum::<usize>() + sections.len().saturating_sub(1).saturating_mul(2)
}

fn serialize_workbook(
    name: &str,
    size_bytes: u64,
    sheet_names: Vec<String>,
    max_chars: usize,
    source: &mut impl WorkbookSource,
) -> Result<AiExcelAttachmentParse, AiExcelAttachmentError> {
    if sheet_names.is_empty() {
        return Err(AiExcelAttachmentError::EmptyWorkbook);
    }

    let sheet_limit = sheet_names.len().min(AI_EXCEL_ATTACHMENT_MAX_SHEETS);
    let omitted_sheets = sheet_names.len().saturating_sub(sheet_limit);

    let mut sections: Vec<SheetSection> = Vec::new();
    let mut used_units = 0usize;
    let mut truncated = omitted_sheets > 0;
    let mut saw_text = false;

    for (sheet_index, sheet_name) in sheet_names.iter().take(sheet_limit).enumerate() {
        let sep_units = if sections.is_empty() { 0 } else { 2 };
        let remaining = max_chars.saturating_sub(used_units);
        if remaining <= sep_units {
            truncated = true;
            break;
        }
        let allowed = remaining - sep_units;

        let grid = source.read_sheet(sheet_index, sheet_name, allowed)?;
        truncated |= grid.truncated;
        if grid.has_text {
            saw_text = true;
        }

        let mut section = format!("Sheet: {sheet_name}");
        if grid.rows.iter().all(|row| row.iter().all(|cell| cell.text.is_empty())) {
            section.push_str("\n(empty sheet)");
        } else {
            for row in grid.rows {
                section.push('\n');
                let escaped: Vec<String> = row.iter().map(escape_tsv_cell_entry).collect();
                section.push_str(&escaped.join("\t"));
            }
        }

        let section_units = utf16_len(&section);
        if section_units > allowed {
            section = truncate_utf16(&section, allowed);
            truncated = true;
            if !section.is_empty() {
                sections.push(SheetSection { sheet_index, sheet_name: sheet_name.clone(), text: section });
            }
            break;
        }
        used_units += sep_units + section_units;
        sections.push(SheetSection { sheet_index, sheet_name: sheet_name.clone(), text: section });
    }

    // Extract images strictly for sheets that survived the sheet/character
    // budgets. If reserving room for trailing notices drops a trailing sheet
    // completely, re-extract once so dropped sheets never contribute images.
    let mut resolved = ResolvedMedia::default();
    let mut notices_block = String::new();
    for _ in 0..2 {
        let included_sheets: Vec<(usize, String)> =
            sections.iter().map(|s| (s.sheet_index, s.sheet_name.clone())).collect();
        resolved = source.resolve_media(&included_sheets);
        notices_block = build_trailing_notices(omitted_sheets, &resolved).join("\n\n");
        let notices_units = utf16_len(&notices_block);
        if notices_block.is_empty() || notices_units + 2 >= max_chars {
            break;
        }
        let target_sections_budget = max_chars - notices_units - 2;
        let mut dropped_sheet = false;
        while joined_sections_utf16_len(&sections) > target_sections_budget {
            let total = joined_sections_utf16_len(&sections);
            let excess = total - target_sections_budget;
            let Some(last) = sections.last_mut() else {
                break;
            };
            let last_units = utf16_len(&last.text);
            if last_units > excess {
                last.text = truncate_utf16(&last.text, last_units - excess);
                truncated = true;
                if last.text.is_empty() {
                    sections.pop();
                    dropped_sheet = true;
                }
                break;
            } else {
                sections.pop();
                dropped_sheet = true;
                truncated = true;
            }
        }
        if !dropped_sheet {
            break;
        }
    }

    let mut parts: Vec<String> = sections.into_iter().map(|s| s.text).collect();
    if !notices_block.is_empty() {
        parts.push(notices_block);
    }

    let mut content = parts.join("\n\n");
    if utf16_len(&content) > max_chars {
        content = truncate_utf16(&content, max_chars);
        truncated = true;
    }
    if !saw_text && resolved.picture_count == 0 && !resolved.has_charts {
        return Err(AiExcelAttachmentError::EmptyWorkbook);
    }
    if content.trim().is_empty() {
        return Err(AiExcelAttachmentError::EmptyWorkbook);
    }

    Ok(AiExcelAttachmentParse {
        name: basename(name),
        content,
        truncated,
        size_bytes,
        sheet_names,
        has_pictures: resolved.picture_count > 0,
        picture_count: resolved.picture_count,
        has_charts: resolved.has_charts,
        images: resolved.images,
    })
}

fn build_trailing_notices(omitted_sheets: usize, media: &ResolvedMedia) -> Vec<String> {
    let mut notices = Vec::new();
    if omitted_sheets > 0 {
        notices.push(format!("[{omitted_sheets} additional sheet(s) omitted]"));
    }
    if media.has_charts {
        notices.push("[Workbook contains charts; chart drawings are omitted. Cell values are included.]".to_string());
    }
    if media.picture_count > 0 && media.images.is_empty() {
        notices.push(format!(
            "[Workbook contains {} embedded picture(s) that could not be attached as images.]",
            media.picture_count
        ));
    } else if media.omitted_image_count > 0 {
        notices.push(format!(
            "[{} embedded picture(s) omitted after the image attachment budget.]",
            media.omitted_image_count
        ));
    }
    notices
}

// ---------------------------------------------------------------------------
// Actual-inflated-bytes ZIP preflight & sheet-scoped OOXML media index
// ---------------------------------------------------------------------------

#[derive(Default)]
struct SheetMediaPlan {
    picture_cells: HashSet<(usize, usize)>,
    picture_count: usize,
    has_charts: bool,
    image_paths: Vec<String>,
}

struct XlsxMediaIndex<'a> {
    zip: zip::ZipArchive<Cursor<&'a [u8]>>,
    zip_entries: HashMap<String, String>,
    zip_entries_lower: HashMap<String, String>,
    per_sheet: HashMap<usize, SheetMediaPlan>,
    has_workbook_charts: bool,
}

impl XlsxMediaIndex<'_> {
    fn resolve_zip_entry_name(&self, norm_path: &str) -> Option<&str> {
        let normalized = norm_path.replace('\\', "/");
        let trimmed = normalized.trim_start_matches('/');
        self.zip_entries
            .get(trimmed)
            .or_else(|| self.zip_entries_lower.get(&trimmed.to_ascii_lowercase()))
            .map(String::as_str)
    }

    fn read_text(&mut self, norm_path: &str) -> Result<String, String> {
        let raw_name = self.resolve_zip_entry_name(norm_path).ok_or_else(|| "Missing zip entry".to_string())?;
        let raw_name = raw_name.to_string();
        read_zip_text(&mut self.zip, &raw_name)
    }

    fn extract_for_sheets(&mut self, included_sheets: &[(usize, String)]) -> ResolvedMedia {
        let mut resolved = ResolvedMedia {
            picture_count: 0,
            omitted_image_count: 0,
            has_charts: self.has_workbook_charts,
            images: Vec::new(),
        };
        let mut seen_media_paths: HashSet<String> = HashSet::new();
        let mut image_bytes_total = 0usize;

        for (sheet_index, sheet_name) in included_sheets {
            let Some(plan) = self.per_sheet.get(sheet_index) else {
                continue;
            };
            resolved.has_charts |= plan.has_charts;
            resolved.picture_count = resolved.picture_count.saturating_add(plan.picture_count);

            // Clone path list only for sheets that actually have pictures.
            let image_paths = plan.image_paths.clone();
            for media_path in image_paths {
                let dedup_key = media_path.to_ascii_lowercase();
                if !seen_media_paths.insert(dedup_key) {
                    continue;
                }
                if resolved.images.len() >= AI_EXCEL_ATTACHMENT_MAX_IMAGES {
                    resolved.omitted_image_count += 1;
                    continue;
                }
                let Some(media_type) = image_media_type(&media_path) else {
                    resolved.omitted_image_count += 1;
                    continue;
                };
                let Some(raw_name) = self.resolve_zip_entry_name(&media_path).map(str::to_string) else {
                    resolved.omitted_image_count += 1;
                    continue;
                };
                let Ok(img_bytes) = read_zip_bytes(&mut self.zip, &raw_name, AI_EXCEL_ATTACHMENT_MAX_IMAGE_BYTES)
                else {
                    resolved.omitted_image_count += 1;
                    continue;
                };
                if img_bytes.is_empty() {
                    resolved.omitted_image_count += 1;
                    continue;
                }
                if image_bytes_total.saturating_add(img_bytes.len()) > AI_EXCEL_ATTACHMENT_MAX_IMAGE_TOTAL_BYTES {
                    resolved.omitted_image_count += 1;
                    continue;
                }
                image_bytes_total += img_bytes.len();
                resolved.images.push(AiExcelAttachmentImage {
                    name: basename(&media_path),
                    media_type: media_type.to_string(),
                    data: base64::engine::general_purpose::STANDARD.encode(&img_bytes),
                    size_bytes: img_bytes.len(),
                    sheet_name: Some(sheet_name.clone()),
                });
            }
        }

        resolved.picture_count = resolved.picture_count.max(resolved.images.len());
        resolved
    }
}

fn is_zip_password_error(error: &ZipError) -> bool {
    matches!(error, ZipError::InvalidPassword)
        || matches!(error, ZipError::UnsupportedArchive(msg) if msg.to_ascii_lowercase().contains("password"))
}

fn inspect_xlsx_media_index(bytes: &[u8]) -> Result<XlsxMediaIndex<'_>, AiExcelAttachmentError> {
    let mut zip = zip::ZipArchive::new(Cursor::new(bytes))
        .map_err(|_| AiExcelAttachmentError::ParseFailed("Could not parse the Excel workbook".to_string()))?;
    if zip.len() > AI_EXCEL_ZIP_MAX_ENTRIES {
        return Err(AiExcelAttachmentError::ParseFailed("The Excel workbook has too many archive entries".to_string()));
    }

    // Drain actual inflated bytes into a fixed stack scratch buffer so forged
    // central-directory `uncompressed_size` headers cannot bypass ZIP-bomb caps.
    let mut scratch = [0u8; 16 * 1024];
    let mut total_uncompressed: u64 = 0;
    let mut zip_entries: HashMap<String, String> = HashMap::with_capacity(zip.len());
    let mut zip_entries_lower: HashMap<String, String> = HashMap::with_capacity(zip.len());
    let mut has_workbook_charts = false;

    for index in 0..zip.len() {
        let mut entry = match zip.by_index(index) {
            Ok(entry) => entry,
            Err(ref err) if is_zip_password_error(err) => {
                return Err(AiExcelAttachmentError::UnreadableOrPasswordProtected);
            }
            Err(_) => {
                return Err(AiExcelAttachmentError::ParseFailed("Could not parse the Excel workbook".to_string()));
            }
        };
        let raw_name = entry.name().to_string();
        let norm_name = raw_name.replace('\\', "/");
        let norm_trimmed = norm_name.trim_start_matches('/').to_string();
        let norm_lower = norm_trimmed.to_ascii_lowercase();
        let is_critical = is_critical_xlsx_xml(&norm_trimmed);
        let declared_size = entry.size();

        if is_critical && declared_size > AI_EXCEL_ZIP_MAX_CRITICAL_XML_BYTES {
            return Err(AiExcelAttachmentError::ParseFailed(
                "The Excel workbook XML metadata is too large".to_string(),
            ));
        }
        if total_uncompressed.saturating_add(declared_size) > AI_EXCEL_ZIP_MAX_TOTAL_UNCOMPRESSED_BYTES {
            return Err(AiExcelAttachmentError::ParseFailed(
                "The Excel workbook uncompressed size is too large".to_string(),
            ));
        }

        let remaining_total = AI_EXCEL_ZIP_MAX_TOTAL_UNCOMPRESSED_BYTES.saturating_sub(total_uncompressed);
        let entry_cap =
            if is_critical { AI_EXCEL_ZIP_MAX_CRITICAL_XML_BYTES.min(remaining_total) } else { remaining_total };

        let mut actual_entry_bytes: u64 = 0;
        let mut limited = entry.by_ref().take(entry_cap.saturating_add(1));
        loop {
            let n = limited
                .read(&mut scratch)
                .map_err(|_| AiExcelAttachmentError::ParseFailed("Could not parse the Excel workbook".to_string()))?;
            if n == 0 {
                break;
            }
            actual_entry_bytes = actual_entry_bytes.saturating_add(n as u64);
            if is_critical && actual_entry_bytes > AI_EXCEL_ZIP_MAX_CRITICAL_XML_BYTES {
                return Err(AiExcelAttachmentError::ParseFailed(
                    "The Excel workbook XML metadata is too large".to_string(),
                ));
            }
            if total_uncompressed.saturating_add(actual_entry_bytes) > AI_EXCEL_ZIP_MAX_TOTAL_UNCOMPRESSED_BYTES {
                return Err(AiExcelAttachmentError::ParseFailed(
                    "The Excel workbook uncompressed size is too large".to_string(),
                ));
            }
        }
        total_uncompressed = total_uncompressed.saturating_add(actual_entry_bytes);

        if norm_lower.starts_with("xl/charts/") && !norm_lower.ends_with('/') {
            has_workbook_charts = true;
        }
        if !norm_trimmed.ends_with('/') {
            zip_entries.insert(norm_trimmed, raw_name.clone());
            zip_entries_lower.insert(norm_lower, raw_name);
        }
    }

    let mut media_index =
        XlsxMediaIndex { zip, zip_entries, zip_entries_lower, per_sheet: HashMap::new(), has_workbook_charts };

    let sheet_drawings = worksheet_drawing_paths(&mut media_index);
    for (sheet_index, drawing_paths) in sheet_drawings.into_iter().enumerate().take(AI_EXCEL_ATTACHMENT_MAX_SHEETS) {
        if drawing_paths.is_empty() {
            continue;
        }
        let mut plan = SheetMediaPlan::default();
        for drawing_path in drawing_paths {
            let Ok(xml) = media_index.read_text(&drawing_path) else {
                continue;
            };
            let summary = parse_drawing_anchors(&xml);
            plan.has_charts |= summary.has_charts;
            plan.picture_count = plan.picture_count.saturating_add(summary.picture_count);
            for coord in summary.picture_cells {
                if plan.picture_cells.len() < AI_EXCEL_MAX_PICTURE_ANCHORS_PER_DRAWING {
                    plan.picture_cells.insert(coord);
                }
            }
            if !summary.blip_rids.is_empty() {
                let drawing_rels_path = sheet_rels_path(&drawing_path);
                if let Ok(drawing_rels) = media_index.read_text(&drawing_rels_path) {
                    let targets = relationship_targets_map(&drawing_rels);
                    let base_dir = sheet_dir(&drawing_path);
                    for rid in summary.blip_rids {
                        if let Some(target) = targets.get(&rid) {
                            plan.image_paths.push(resolve_xl_target(&base_dir, target));
                        }
                    }
                }
            }
        }
        if plan.has_charts || plan.picture_count > 0 || !plan.picture_cells.is_empty() || !plan.image_paths.is_empty() {
            media_index.per_sheet.insert(sheet_index, plan);
        }
    }

    Ok(media_index)
}

fn is_critical_xlsx_xml(norm_name: &str) -> bool {
    matches!(
        norm_name.to_ascii_lowercase().as_str(),
        "xl/sharedstrings.xml"
            | "xl/styles.xml"
            | "xl/workbook.xml"
            | "xl/_rels/workbook.xml.rels"
            | "[content_types].xml"
    )
}

fn worksheet_drawing_paths(media_index: &mut XlsxMediaIndex<'_>) -> Vec<Vec<String>> {
    let Ok(workbook_xml) = media_index.read_text("xl/workbook.xml") else {
        return Vec::new();
    };
    let workbook_rels = media_index.read_text("xl/_rels/workbook.xml.rels").unwrap_or_default();
    let workbook_targets = relationship_targets_map(&workbook_rels);
    let mut paths = Vec::new();
    for sheet_rid in workbook_sheet_rids(&workbook_xml) {
        let Some(sheet_target) = workbook_targets.get(&sheet_rid) else {
            paths.push(Vec::new());
            continue;
        };
        let sheet_path = resolve_xl_target("xl", sheet_target);
        let rels_path = sheet_rels_path(&sheet_path);
        let Ok(sheet_rels) = media_index.read_text(&rels_path) else {
            paths.push(Vec::new());
            continue;
        };
        let base_dir = sheet_dir(&sheet_path);
        let sheet_drawings = drawing_targets_from_rels(&sheet_rels)
            .into_iter()
            .map(|target| resolve_xl_target(&base_dir, &target))
            .collect();
        paths.push(sheet_drawings);
    }
    paths
}

fn local_name_eq(name: &[u8], expected: &[u8]) -> bool {
    let local = match name.iter().rposition(|&b| b == b':') {
        Some(pos) => &name[pos + 1..],
        None => name,
    };
    local == expected
}

fn xml_attr_local(decoder: quick_xml::Decoder, elem: &BytesStart<'_>, expected_local: &[u8]) -> Option<String> {
    for attr in elem.attributes().flatten() {
        if local_name_eq(attr.key.as_ref(), expected_local) {
            if let Ok(value) = attr.decode_and_unescape_value(decoder) {
                return Some(value.into_owned());
            }
        }
    }
    None
}

fn xml_attr_exact_or_local(
    decoder: quick_xml::Decoder,
    elem: &BytesStart<'_>,
    exact: &[u8],
    fallback_local: &[u8],
) -> Option<String> {
    let mut fallback = None;
    for attr in elem.attributes().flatten() {
        let key = attr.key.as_ref();
        if key == exact {
            if let Ok(value) = attr.decode_and_unescape_value(decoder) {
                return Some(value.into_owned());
            }
        } else if fallback.is_none() && local_name_eq(key, fallback_local) {
            if let Ok(value) = attr.decode_and_unescape_value(decoder) {
                fallback = Some(value.into_owned());
            }
        }
    }
    fallback
}

fn is_external_relationship(decoder: quick_xml::Decoder, elem: &BytesStart<'_>) -> bool {
    xml_attr_local(decoder, elem, b"TargetMode").is_some_and(|mode| mode.eq_ignore_ascii_case("External"))
}

fn workbook_sheet_rids(xml: &str) -> Vec<String> {
    let mut reader = XmlReader::from_str(xml);
    let mut rids = Vec::new();
    let mut buf = Vec::new();
    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref elem) | Event::Empty(ref elem)) if local_name_eq(elem.name().as_ref(), b"sheet") => {
                if let Some(rid) = xml_attr_exact_or_local(reader.decoder(), elem, b"r:id", b"id") {
                    rids.push(rid);
                    if rids.len() >= AI_EXCEL_ATTACHMENT_MAX_SHEETS {
                        break;
                    }
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    rids
}

fn relationship_targets_map(rels_xml: &str) -> HashMap<String, String> {
    let mut reader = XmlReader::from_str(rels_xml);
    let mut buf = Vec::new();
    let mut map = HashMap::new();
    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref elem) | Event::Empty(ref elem))
                if local_name_eq(elem.name().as_ref(), b"Relationship") =>
            {
                let decoder = reader.decoder();
                if is_external_relationship(decoder, elem) {
                    buf.clear();
                    continue;
                }
                if let (Some(id), Some(target)) =
                    (xml_attr_local(decoder, elem, b"Id"), xml_attr_local(decoder, elem, b"Target"))
                {
                    map.insert(id, target);
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    map
}

fn drawing_targets_from_rels(rels_xml: &str) -> Vec<String> {
    let mut reader = XmlReader::from_str(rels_xml);
    let mut buf = Vec::new();
    let mut targets = Vec::new();
    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref elem) | Event::Empty(ref elem))
                if local_name_eq(elem.name().as_ref(), b"Relationship") =>
            {
                let decoder = reader.decoder();
                if is_external_relationship(decoder, elem) {
                    buf.clear();
                    continue;
                }
                if xml_attr_local(decoder, elem, b"Type").is_some_and(|value| value.ends_with("/drawing")) {
                    if let Some(target) = xml_attr_local(decoder, elem, b"Target") {
                        targets.push(target);
                    }
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    targets
}

fn sheet_rels_path(sheet_path: &str) -> String {
    match sheet_path.rsplit_once('/') {
        Some((dir, file)) => format!("{dir}/_rels/{file}.rels"),
        None => format!("_rels/{sheet_path}.rels"),
    }
}

fn sheet_dir(sheet_path: &str) -> String {
    sheet_path.rsplit_once('/').map(|(dir, _)| dir.to_string()).unwrap_or_else(|| "xl".to_string())
}

fn resolve_xl_target(base_dir: &str, target: &str) -> String {
    let normalized = target.replace('\\', "/");
    let joined = if normalized.starts_with('/') {
        normalized.trim_start_matches('/').to_string()
    } else if base_dir == "xl" && normalized.starts_with("xl/") {
        normalized
    } else {
        format!("{base_dir}/{normalized}")
    };
    let mut parts = Vec::new();
    for part in joined.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." {
            parts.pop();
        } else {
            parts.push(part);
        }
    }
    parts.join("/")
}

#[derive(Default)]
struct DrawingSummary {
    picture_cells: HashSet<(usize, usize)>,
    picture_count: usize,
    has_charts: bool,
    blip_rids: Vec<String>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum AnchorKind {
    OneCell,
    TwoCell,
    Absolute,
}

impl AnchorKind {
    fn from_name(name: &[u8]) -> Option<Self> {
        if local_name_eq(name, b"oneCellAnchor") {
            Some(Self::OneCell)
        } else if local_name_eq(name, b"twoCellAnchor") {
            Some(Self::TwoCell)
        } else if local_name_eq(name, b"absoluteAnchor") {
            Some(Self::Absolute)
        } else {
            None
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum CoordKind {
    Col,
    Row,
}

fn parse_drawing_anchors(xml: &str) -> DrawingSummary {
    let mut reader = XmlReader::from_str(xml);
    let mut buf = Vec::new();
    let mut summary = DrawingSummary::default();

    let mut active_anchor: Option<AnchorKind> = None;
    let mut in_from = false;
    let mut in_pic_depth: usize = 0;
    let mut coord_kind: Option<CoordKind> = None;
    let mut coord_text = String::new();
    let mut anchor_col: Option<usize> = None;
    let mut anchor_row: Option<usize> = None;
    let mut anchor_pics: usize = 0;

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref elem)) => {
                let name = elem.name();
                let raw = name.as_ref();
                if let Some(kind) = AnchorKind::from_name(raw) {
                    active_anchor = Some(kind);
                    in_from = false;
                    coord_kind = None;
                    coord_text.clear();
                    anchor_col = None;
                    anchor_row = None;
                    anchor_pics = 0;
                } else if active_anchor.is_some() {
                    if local_name_eq(raw, b"from") {
                        in_from = true;
                    } else if in_from && local_name_eq(raw, b"col") {
                        coord_kind = Some(CoordKind::Col);
                        coord_text.clear();
                    } else if in_from && local_name_eq(raw, b"row") {
                        coord_kind = Some(CoordKind::Row);
                        coord_text.clear();
                    } else if local_name_eq(raw, b"pic") {
                        anchor_pics += 1;
                        in_pic_depth += 1;
                    } else if in_pic_depth > 0 && local_name_eq(raw, b"blip") {
                        if let Some(rid) = xml_attr_exact_or_local(reader.decoder(), elem, b"r:embed", b"embed") {
                            if !rid.is_empty() && summary.blip_rids.len() < AI_EXCEL_MAX_PICTURE_ANCHORS_PER_DRAWING {
                                summary.blip_rids.push(rid);
                            }
                        }
                    }
                }
                if local_name_eq(raw, b"chart") || local_name_eq(raw, b"graphicFrame") {
                    summary.has_charts = true;
                }
            }
            Ok(Event::Empty(ref elem)) => {
                let name = elem.name();
                let raw = name.as_ref();
                if active_anchor.is_some() {
                    if local_name_eq(raw, b"pic") {
                        anchor_pics += 1;
                    } else if in_pic_depth > 0 && local_name_eq(raw, b"blip") {
                        if let Some(rid) = xml_attr_exact_or_local(reader.decoder(), elem, b"r:embed", b"embed") {
                            if !rid.is_empty() && summary.blip_rids.len() < AI_EXCEL_MAX_PICTURE_ANCHORS_PER_DRAWING {
                                summary.blip_rids.push(rid);
                            }
                        }
                    }
                }
                if local_name_eq(raw, b"chart") || local_name_eq(raw, b"graphicFrame") {
                    summary.has_charts = true;
                }
            }
            Ok(Event::Text(ref text)) => {
                if coord_kind.is_some() {
                    if let Ok(decoded) = text.unescape() {
                        coord_text.push_str(&decoded);
                    }
                }
            }
            Ok(Event::End(ref elem)) => {
                let name = elem.name();
                let raw = name.as_ref();
                if local_name_eq(raw, b"pic") {
                    in_pic_depth = in_pic_depth.saturating_sub(1);
                } else if let Some(kind) = AnchorKind::from_name(raw) {
                    if active_anchor == Some(kind) {
                        if anchor_pics > 0 {
                            summary.picture_count = summary.picture_count.saturating_add(anchor_pics);
                            if let (Some(row), Some(col)) = (anchor_row, anchor_col) {
                                if summary.picture_cells.len() < AI_EXCEL_MAX_PICTURE_ANCHORS_PER_DRAWING {
                                    summary.picture_cells.insert((row, col));
                                }
                            }
                        }
                        active_anchor = None;
                        in_from = false;
                        in_pic_depth = 0;
                        coord_kind = None;
                        coord_text.clear();
                    }
                } else if in_from && local_name_eq(raw, b"from") {
                    in_from = false;
                    coord_kind = None;
                    coord_text.clear();
                } else if coord_kind == Some(CoordKind::Col) && local_name_eq(raw, b"col") {
                    anchor_col = coord_text.trim().parse().ok();
                    coord_kind = None;
                    coord_text.clear();
                } else if coord_kind == Some(CoordKind::Row) && local_name_eq(raw, b"row") {
                    anchor_row = coord_text.trim().parse().ok();
                    coord_kind = None;
                    coord_text.clear();
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }

    summary
}

fn read_zip_text<R: Read + std::io::Seek>(zip: &mut zip::ZipArchive<R>, name: &str) -> Result<String, String> {
    let bytes = read_zip_bytes(zip, name, AI_EXCEL_DRAWING_MAX_BYTES)?;
    String::from_utf8(bytes).map_err(|_| "Excel drawing part is not valid UTF-8".to_string())
}

fn read_zip_bytes<R: Read + std::io::Seek>(
    zip: &mut zip::ZipArchive<R>,
    name: &str,
    max_bytes: usize,
) -> Result<Vec<u8>, String> {
    let entry = zip.by_name(name).map_err(|error| error.to_string())?;
    if entry.size() > max_bytes as u64 {
        return Err("Excel zip part is too large".to_string());
    }
    let mut bounded = entry.take((max_bytes as u64) + 1);
    let mut bytes = Vec::new();
    bounded.read_to_end(&mut bytes).map_err(|error| error.to_string())?;
    if bytes.len() > max_bytes {
        return Err("Excel zip part is too large".to_string());
    }
    Ok(bytes)
}

fn image_media_type(name: &str) -> Option<&'static str> {
    let lower = name.to_ascii_lowercase();
    if lower.ends_with(".png") {
        Some("image/png")
    } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        Some("image/jpeg")
    } else if lower.ends_with(".gif") {
        Some("image/gif")
    } else if lower.ends_with(".webp") {
        Some("image/webp")
    } else {
        None
    }
}

fn mark_picture_cell(value: &str) -> String {
    if value.trim().is_empty() {
        AI_EXCEL_IMAGE_CELL_MARKER.to_string()
    } else if value.contains(AI_EXCEL_IMAGE_CELL_MARKER) {
        value.to_string()
    } else {
        format!("{value} {AI_EXCEL_IMAGE_CELL_MARKER}")
    }
}

fn escape_tsv_cell_entry(cell: &SheetCell) -> String {
    if cell.force_quote || cell.text.contains(['\t', '\n', '\r', '"']) {
        format!("\"{}\"", cell.text.replace('"', "\"\""))
    } else {
        cell.text.clone()
    }
}

fn utf16_len(value: &str) -> usize {
    value.encode_utf16().count()
}

/// Scan `value` up to `max_units` UTF-16 code units without allocating.
/// Returns `(byte_end, used_utf16_units, exceeded_max)`.
fn prefix_utf16_slice(value: &str, max_units: usize) -> (usize, usize, bool) {
    let mut used_units = 0usize;
    let mut byte_end = 0usize;
    for (idx, ch) in value.char_indices() {
        let len = ch.len_utf16();
        if used_units + len > max_units {
            return (idx, used_units, true);
        }
        used_units += len;
        byte_end = idx + ch.len_utf8();
    }
    (byte_end, used_units, false)
}

fn truncate_utf16(value: &str, max_units: usize) -> String {
    let (byte_end, _, _) = prefix_utf16_slice(value, max_units);
    value[..byte_end].to_string()
}

fn validate_magic(extension: &str, bytes: &[u8]) -> Result<(), AiExcelAttachmentError> {
    if extension == "xlsx" {
        if bytes.starts_with(ZIP_MAGIC) {
            return Ok(());
        }
        return Err(AiExcelAttachmentError::UnreadableOrPasswordProtected);
    }
    if bytes.starts_with(OLE_MAGIC) {
        return Ok(());
    }
    Err(AiExcelAttachmentError::UnreadableOrPasswordProtected)
}

fn excel_extension(name: &str) -> Option<&'static str> {
    let extension = Path::new(name).extension()?.to_str()?.to_ascii_lowercase();
    match extension.as_str() {
        "xlsx" => Some("xlsx"),
        "xls" => Some("xls"),
        _ => None,
    }
}

fn basename(name: &str) -> String {
    name.rsplit(['/', '\\']).find(|part| !part.is_empty()).unwrap_or(name).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use dbx_formats::xlsx_export::{build_xlsx_workbook, build_xlsx_workbook_multi, XlsxWorksheetData};
    use serde_json::json;
    use std::io::Write;
    use std::path::PathBuf;

    const PNG_1X1: &[u8] = &[
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00,
        0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4, 0x89, 0x00, 0x00, 0x00,
        0x0D, 0x49, 0x44, 0x41, 0x54, 0x78, 0xDA, 0x63, 0x64, 0xF8, 0xCF, 0x50, 0x0F, 0x00, 0x03, 0x86, 0x01, 0x80,
        0x5A, 0x34, 0x7D, 0x6B, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
    ];

    fn worksheet(name: &str, columns: &[&str], rows: Vec<Vec<serde_json::Value>>) -> XlsxWorksheetData {
        XlsxWorksheetData {
            sheet_name: Some(name.to_string()),
            columns: columns.iter().map(|column| column.to_string()).collect(),
            column_types: vec![],
            column_comments: vec![],
            rows,
            numeric_column_right_align: false,
            auto_filter: None,
            header_comment_rows: false,
        }
    }

    fn write_temp(name: &str, bytes: &[u8]) -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(name);
        std::fs::write(&path, bytes).unwrap();
        (dir, path)
    }

    fn build_custom_xlsx(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut zip = zip::ZipWriter::new(&mut cursor);
            let options = zip::write::SimpleFileOptions::default();
            for (name, data) in entries {
                zip.start_file(*name, options).unwrap();
                zip.write_all(data).unwrap();
            }
            zip.finish().unwrap();
        }
        cursor.into_inner()
    }

    // Minimal valid OLE2/CFB v3 container builder for `.xls` tests.
    fn wrap_in_cfb(stream_name: &str, stream_data: &[u8], use_mini_stream: bool) -> Vec<u8> {
        const SECTOR: usize = 512;
        const FREESECT: u32 = 0xFFFF_FFFF;
        const ENDOFCHAIN: u32 = 0xFFFF_FFFE;
        const FATSECT: u32 = 0xFFFF_FFFD;

        let mut header = vec![0u8; SECTOR];
        header[0..8].copy_from_slice(OLE_MAGIC);
        header[24..26].copy_from_slice(&0x003Eu16.to_le_bytes()); // minor version
        header[26..28].copy_from_slice(&0x0003u16.to_le_bytes()); // major version 3
        header[28..30].copy_from_slice(&0xFFFEu16.to_le_bytes()); // little-endian
        header[30..32].copy_from_slice(&9u16.to_le_bytes()); // 512B sector
        header[32..34].copy_from_slice(&6u16.to_le_bytes()); // 64B mini sector
        header[44..48].copy_from_slice(&1u32.to_le_bytes()); // 1 FAT sector
        header[48..52].copy_from_slice(&1u32.to_le_bytes()); // first dir sector = 1
        header[56..60].copy_from_slice(&4096u32.to_le_bytes()); // mini stream cutoff
        header[68..72].copy_from_slice(&ENDOFCHAIN.to_le_bytes()); // first DIFAT
        header[72..76].copy_from_slice(&0u32.to_le_bytes()); // num DIFAT
        for i in 0..109 {
            let val = if i == 0 { 0u32 } else { FREESECT };
            header[76 + i * 4..76 + (i + 1) * 4].copy_from_slice(&val.to_le_bytes());
        }

        let mut sectors: Vec<[u8; SECTOR]> = Vec::new();
        sectors.push([0u8; SECTOR]); // sector 0: FAT
        sectors.push([0u8; SECTOR]); // sector 1: Directory

        let mut fat = [FREESECT; 128];
        fat[0] = FATSECT;
        fat[1] = ENDOFCHAIN;

        let mut dir = [0u8; SECTOR];
        let write_dir_entry = |dir: &mut [u8], slot: usize, name: &str, obj_type: u8, start: u32, size: u32| {
            let entry = &mut dir[slot * 128..(slot + 1) * 128];
            let utf16: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
            for (i, unit) in utf16.iter().enumerate() {
                entry[i * 2..i * 2 + 2].copy_from_slice(&unit.to_le_bytes());
            }
            entry[64..66].copy_from_slice(&((utf16.len() * 2) as u16).to_le_bytes());
            entry[66] = obj_type;
            entry[67] = 1; // black
            entry[68..72].copy_from_slice(&0xFFFF_FFFFu32.to_le_bytes());
            entry[72..76].copy_from_slice(&0xFFFF_FFFFu32.to_le_bytes());
            entry[76..80].copy_from_slice(&0xFFFF_FFFFu32.to_le_bytes());
            entry[116..120].copy_from_slice(&start.to_le_bytes());
            entry[120..124].copy_from_slice(&size.to_le_bytes());
        };

        if use_mini_stream {
            assert!(stream_data.len() < 4096);
            // Sector 2: MiniFAT; Sector 3..: MiniStream holding stream_data
            let mini_sectors = stream_data.len().div_ceil(64).max(1);
            let mut minifat_sector = [0u8; SECTOR];
            for i in 0..128 {
                let val = if i + 1 < mini_sectors {
                    (i + 1) as u32
                } else if i + 1 == mini_sectors {
                    ENDOFCHAIN
                } else {
                    FREESECT
                };
                minifat_sector[i * 4..(i + 1) * 4].copy_from_slice(&val.to_le_bytes());
            }
            sectors.push(minifat_sector); // sector 2
            fat[2] = ENDOFCHAIN;
            header[60..64].copy_from_slice(&2u32.to_le_bytes()); // first MiniFAT sector
            header[64..68].copy_from_slice(&1u32.to_le_bytes()); // num MiniFAT sectors

            let mini_bytes_len = mini_sectors * 64;
            let data_sectors = mini_bytes_len.div_ceil(SECTOR);
            let first_mini_stream_sector = sectors.len() as u32;
            for s in 0..data_sectors {
                let mut sec = [0u8; SECTOR];
                let off = s * SECTOR;
                if off < stream_data.len() {
                    let take = (stream_data.len() - off).min(SECTOR);
                    sec[..take].copy_from_slice(&stream_data[off..off + take]);
                }
                let sid = sectors.len();
                sectors.push(sec);
                fat[sid] = if s + 1 < data_sectors { (sid + 1) as u32 } else { ENDOFCHAIN };
            }
            write_dir_entry(&mut dir, 0, "Root Entry", 5, first_mini_stream_sector, mini_bytes_len as u32);
            dir[76..80].copy_from_slice(&1u32.to_le_bytes()); // child = slot 1
            write_dir_entry(&mut dir, 1, stream_name, 2, 0, stream_data.len() as u32);
        } else {
            header[60..64].copy_from_slice(&ENDOFCHAIN.to_le_bytes());
            header[64..68].copy_from_slice(&0u32.to_le_bytes());
            // Pad stream logically in CFB to >= 4096 bytes if needed, or store exact size >= 4096
            let padded_len = stream_data.len().max(4096);
            let data_sectors = padded_len.div_ceil(SECTOR);
            let first_data_sector = sectors.len() as u32;
            for s in 0..data_sectors {
                let mut sec = [0u8; SECTOR];
                let off = s * SECTOR;
                if off < stream_data.len() {
                    let take = (stream_data.len() - off).min(SECTOR);
                    sec[..take].copy_from_slice(&stream_data[off..off + take]);
                }
                let sid = sectors.len();
                sectors.push(sec);
                fat[sid] = if s + 1 < data_sectors { (sid + 1) as u32 } else { ENDOFCHAIN };
            }
            write_dir_entry(&mut dir, 0, "Root Entry", 5, ENDOFCHAIN, 0);
            dir[76..80].copy_from_slice(&1u32.to_le_bytes());
            write_dir_entry(&mut dir, 1, stream_name, 2, first_data_sector, padded_len as u32);
        }

        for (i, val) in fat.iter().enumerate() {
            sectors[0][i * 4..(i + 1) * 4].copy_from_slice(&val.to_le_bytes());
        }
        sectors[1] = dir;

        let mut out = header;
        for sec in sectors {
            out.extend_from_slice(&sec);
        }
        out
    }

    fn push_biff_rec(buf: &mut Vec<u8>, typ: u16, payload: &[u8]) {
        buf.extend_from_slice(&typ.to_le_bytes());
        buf.extend_from_slice(&(payload.len() as u16).to_le_bytes());
        buf.extend_from_slice(payload);
    }

    fn biff8_bof(dt: u16) -> [u8; 16] {
        let mut p = [0u8; 16];
        p[0..2].copy_from_slice(&0x0600u16.to_le_bytes()); // BIFF8
        p[2..4].copy_from_slice(&dt.to_le_bytes());
        p
    }

    fn biff8_boundsheet(offset: u32, dt: u8, name: &str) -> Vec<u8> {
        let mut p = Vec::new();
        p.extend_from_slice(&offset.to_le_bytes());
        p.push(0); // visible
        p.push(dt);
        p.push(name.len() as u8);
        p.push(0); // compressed Latin-1
        p.extend_from_slice(name.as_bytes());
        p
    }

    #[test]
    fn parses_multi_sheet_headers_and_values() {
        let bytes = build_xlsx_workbook_multi(&[
            worksheet("Orders", &["id", "total"], vec![vec![json!(1), json!(42)]]),
            worksheet("Notes", &["text"], vec![vec![json!("keep header")]]),
        ])
        .unwrap();
        let parsed = parse_ai_excel_attachment_bytes("report.xlsx", &bytes, 12_000).unwrap();
        assert!(parsed.content.contains("Sheet: Orders"));
        assert!(parsed.content.contains("id\ttotal"));
        assert!(parsed.content.contains("1\t42"));
        assert!(parsed.content.contains("Sheet: Notes"));
        assert!(parsed.content.contains("keep header"));
        assert!(!parsed.truncated);
        assert_eq!(parsed.sheet_names, vec!["Orders", "Notes"]);
        assert_eq!(parsed.name, "report.xlsx");
    }

    #[test]
    fn keeps_path_out_of_the_attachment_name() {
        let bytes = build_xlsx_workbook(&worksheet("Sheet1", &["id"], vec![vec![json!(1)]])).unwrap();
        let (_dir, path) = write_temp("secret.xlsx", &bytes);
        let parsed =
            parse_ai_excel_attachment_path(&path.to_string_lossy(), r"C:\Users\me\secret.xlsx", 12_000).unwrap();
        assert_eq!(parsed.name, "secret.xlsx");
        assert!(!parsed.content.contains("Users"));
        assert!(!parsed.name.contains('\\'));
    }

    #[test]
    fn truncates_to_the_character_budget() {
        let rows = (0..200).map(|index| vec![json!(format!("row-{index}-{}", "x".repeat(40)))]).collect();
        let bytes = build_xlsx_workbook(&worksheet("Data", &["value"], rows)).unwrap();
        let parsed = parse_ai_excel_attachment_bytes("big.xlsx", &bytes, 80).unwrap();
        assert!(parsed.truncated);
        assert!(utf16_len(&parsed.content) <= 80);
    }

    #[test]
    fn truncates_by_utf16_code_units_for_non_bmp_emoji() {
        let rows = (0..50).map(|_| vec![json!("😀🚀🎉🔥✨")]).collect();
        let bytes = build_xlsx_workbook(&worksheet("Emoji", &["icons"], rows)).unwrap();
        let parsed = parse_ai_excel_attachment_bytes("emoji.xlsx", &bytes, 60).unwrap();
        assert!(parsed.truncated);
        assert!(utf16_len(&parsed.content) <= 60);
    }

    #[test]
    fn rejects_empty_workbook() {
        let bytes = build_xlsx_workbook(&worksheet("Empty", &[], vec![])).unwrap();
        let error = parse_ai_excel_attachment_bytes("empty.xlsx", &bytes, 12_000).unwrap_err();
        assert_eq!(error, AiExcelAttachmentError::EmptyWorkbook);
        assert!(error.to_string().contains("empty"));
    }

    #[test]
    fn rejects_corrupt_and_password_like_files() {
        let error = parse_ai_excel_attachment_bytes("bad.xlsx", b"not-a-workbook", 12_000).unwrap_err();
        assert_eq!(error, AiExcelAttachmentError::UnreadableOrPasswordProtected);
        assert!(error.to_string().contains("unreadable") || error.to_string().contains("password"));

        let ole = [0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1, 0, 1, 2, 3];
        let error = parse_ai_excel_attachment_bytes("locked.xlsx", &ole, 12_000).unwrap_err();
        assert_eq!(error, AiExcelAttachmentError::UnreadableOrPasswordProtected);
        assert!(error.to_string().contains("unreadable") || error.to_string().contains("password"));
    }

    #[test]
    fn rejects_unsupported_extension_and_missing_data_and_non_file() {
        assert_eq!(
            parse_ai_excel_attachment_bytes("notes.csv", b"a,b\n1,2", 12_000).unwrap_err(),
            AiExcelAttachmentError::UnsupportedType
        );
        assert_eq!(
            parse_ai_excel_attachment(&AiExcelAttachmentParseRequest {
                name: "missing.xlsx".to_string(),
                path: None,
                bytes: None,
                max_chars: 12_000,
            })
            .unwrap_err(),
            AiExcelAttachmentError::MissingData
        );
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(
            parse_ai_excel_attachment_path(&dir.path().to_string_lossy(), "dir.xlsx", 12_000).unwrap_err(),
            AiExcelAttachmentError::NotAFile
        );
    }

    #[test]
    fn rejects_oversized_workbook() {
        let bytes = vec![0u8; (AI_EXCEL_ATTACHMENT_MAX_BYTES as usize) + 1];
        let error = parse_ai_excel_attachment_bytes("huge.xlsx", &bytes, 12_000).unwrap_err();
        assert!(matches!(error, AiExcelAttachmentError::TooLarge { .. }));
        assert!(error.to_string().contains("20 MB"));
    }

    #[test]
    fn escapes_tabs_and_newlines_in_cells() {
        let bytes = build_xlsx_workbook(&worksheet("Sheet1", &["note"], vec![vec![json!("a\tb\nc")]])).unwrap();
        let parsed = parse_ai_excel_attachment_bytes("escape.xlsx", &bytes, 12_000).unwrap();
        assert!(parsed.content.contains("\"a\tb\nc\""));
    }

    #[test]
    fn preserves_tsv_quote_when_long_cell_truncates_before_tab() {
        let long_with_late_tab = format!("{}\tafter", "a".repeat(200));
        let bytes = build_xlsx_workbook(&worksheet("S", &["c"], vec![vec![json!(long_with_late_tab)]])).unwrap();
        let parsed = parse_ai_excel_attachment_bytes("late-tab.xlsx", &bytes, 40).unwrap();
        assert!(parsed.truncated);
        assert!(utf16_len(&parsed.content) <= 40);
        // Second line starts with opening quote because the full cell contained a tab.
        let lines: Vec<&str> = parsed.content.lines().collect();
        assert!(lines.get(2).is_some_and(|line| line.starts_with('"')));
    }

    #[test]
    fn tiny_max_chars_shorter_than_sheet_header_is_not_empty_workbook() {
        let bytes =
            build_xlsx_workbook(&worksheet("VeryLongSheetHeaderName", &["col"], vec![vec![json!("data")]])).unwrap();
        let parsed = parse_ai_excel_attachment_bytes("tiny.xlsx", &bytes, 10).unwrap();
        assert!(parsed.truncated);
        assert_eq!(parsed.content, "Sheet: Ver");
    }

    #[test]
    fn marks_bytea_png_cells_and_extracts_images_with_sheet_name() {
        let png_hex = concat!(
            "0x89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489",
            "0000000d4944415478da6364f8cf500f00038601805a347d6b0000000049454e44ae426082"
        );
        let bytes = build_xlsx_workbook(&XlsxWorksheetData {
            sheet_name: Some("Images".to_string()),
            columns: vec!["id".to_string(), "photo".to_string()],
            column_types: vec!["int".to_string(), "bytea".to_string()],
            column_comments: vec![],
            rows: vec![vec![json!(1), json!(png_hex)]],
            numeric_column_right_align: false,
            auto_filter: None,
            header_comment_rows: false,
        })
        .unwrap();
        let parsed = parse_ai_excel_attachment_bytes("photos.xlsx", &bytes, 12_000).unwrap();
        assert!(parsed.has_pictures);
        assert!(parsed.picture_count >= 1);
        assert!(parsed.content.contains(AI_EXCEL_IMAGE_CELL_MARKER));
        assert_eq!(parsed.images.len(), 1);
        assert_eq!(parsed.images[0].media_type, "image/png");
        assert_eq!(parsed.images[0].sheet_name.as_deref(), Some("Images"));
        assert!(!parsed.images[0].data.is_empty());
    }

    #[test]
    fn omits_images_from_sheets_past_sheet_limit_and_unreferenced_media() {
        let mut entries: Vec<(String, Vec<u8>)> = vec![
            (
                "[Content_Types].xml".to_string(),
                br#"<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/></Types>"#.to_vec(),
            ),
            (
                "_rels/.rels".to_string(),
                br#"<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>"#.to_vec(),
            ),
        ];

        let mut wb_sheets = String::new();
        let mut wb_rels = String::new();
        for i in 1..=33 {
            wb_sheets.push_str(&format!(r#"<sheet name="S{i}" sheetId="{i}" r:id="rId{i}"/>"#));
            wb_rels.push_str(&format!(
                r#"<Relationship Id="rId{i}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet{i}.xml"/>"#
            ));
            let sheet_xml = format!(
                r#"<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>v{i}</t></is></c></row></sheetData></worksheet>"#
            );
            entries.push((format!("xl/worksheets/sheet{i}.xml"), sheet_xml.into_bytes()));
        }
        entries.push((
            "xl/workbook.xml".to_string(),
            format!(
                r#"<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>{wb_sheets}</sheets></workbook>"#
            )
            .into_bytes(),
        ));
        entries.push((
            "xl/_rels/workbook.xml.rels".to_string(),
            format!(
                r#"<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">{wb_rels}</Relationships>"#
            )
            .into_bytes(),
        ));
        // Attach a drawing + image ONLY to sheet 33 (omitted by AI_EXCEL_ATTACHMENT_MAX_SHEETS),
        // plus an unreferenced orphan image in xl/media/.
        entries.push((
            "xl/worksheets/_rels/sheet33.xml.rels".to_string(),
            br#"<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing33.xml"/></Relationships>"#.to_vec(),
        ));
        entries.push((
            "xl/drawings/drawing33.xml".to_string(),
            br#"<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><xdr:oneCellAnchor><xdr:from><xdr:col>0</xdr:col><xdr:row>0</xdr:row></xdr:from><xdr:pic><xdr:blipFill><a:blip r:embed="rId1"/></xdr:blipFill></xdr:pic></xdr:oneCellAnchor></xdr:wsDr>"#.to_vec(),
        ));
        entries.push((
            "xl/drawings/_rels/drawing33.xml.rels".to_string(),
            br#"<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/sheet33.png"/></Relationships>"#.to_vec(),
        ));
        entries.push(("xl/media/sheet33.png".to_string(), PNG_1X1.to_vec()));
        entries.push(("xl/media/orphan.png".to_string(), PNG_1X1.to_vec()));

        let refs: Vec<(&str, &[u8])> = entries.iter().map(|(k, v)| (k.as_str(), v.as_slice())).collect();
        let xlsx = build_custom_xlsx(&refs);
        let parsed = parse_ai_excel_attachment_bytes("33sheets.xlsx", &xlsx, 12_000).unwrap();
        assert!(parsed.truncated);
        assert!(!parsed.has_pictures);
        assert_eq!(parsed.picture_count, 0);
        assert!(parsed.images.is_empty());
        assert!(parsed.content.contains("[1 additional sheet(s) omitted]"));
    }

    #[test]
    fn omits_images_from_sheets_dropped_by_char_budget_and_keeps_included_sheet_images() {
        let mut s1_rows = String::from(
            r#"<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>"#,
        );
        for r in 1..=20 {
            s1_rows.push_str(&format!(
                r#"<row r="{r}"><c r="A{r}" t="inlineStr"><is><t>sheet1-row-{r}-xxxxxxxxxxxxxxxxxxxx</t></is></c></row>"#
            ));
        }
        s1_rows.push_str("</sheetData></worksheet>");

        let xlsx = build_custom_xlsx(&[
            (
                "[Content_Types].xml",
                br#"<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/></Types>"#,
            ),
            (
                "_rels/.rels",
                br#"<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>"#,
            ),
            (
                "xl/workbook.xml",
                br#"<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="First" sheetId="1" r:id="rId1"/><sheet name="Second" sheetId="2" r:id="rId2"/></sheets></workbook>"#,
            ),
            (
                "xl/_rels/workbook.xml.rels",
                br#"<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/></Relationships>"#,
            ),
            ("xl/worksheets/sheet1.xml", s1_rows.as_bytes()),
            (
                "xl/worksheets/sheet2.xml",
                br#"<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>second</t></is></c></row></sheetData></worksheet>"#,
            ),
            (
                "xl/worksheets/_rels/sheet1.xml.rels",
                br#"<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/></Relationships>"#,
            ),
            (
                "xl/worksheets/_rels/sheet2.xml.rels",
                br#"<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing2.xml"/></Relationships>"#,
            ),
            (
                "xl/drawings/drawing1.xml",
                br#"<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><xdr:oneCellAnchor><xdr:from><xdr:col>1</xdr:col><xdr:row>0</xdr:row></xdr:from><xdr:pic><xdr:blipFill><a:blip r:embed="rId1"/></xdr:blipFill></xdr:pic></xdr:oneCellAnchor></xdr:wsDr>"#,
            ),
            (
                "xl/drawings/_rels/drawing1.xml.rels",
                br#"<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/first.png"/></Relationships>"#,
            ),
            (
                "xl/drawings/drawing2.xml",
                br#"<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><xdr:oneCellAnchor><xdr:from><xdr:col>0</xdr:col><xdr:row>0</xdr:row></xdr:from><xdr:pic><xdr:blipFill><a:blip r:embed="rId1"/></xdr:blipFill></xdr:pic></xdr:oneCellAnchor></xdr:wsDr>"#,
            ),
            (
                "xl/drawings/_rels/drawing2.xml.rels",
                br#"<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/second.png"/></Relationships>"#,
            ),
            ("xl/media/first.png", PNG_1X1),
            ("xl/media/second.png", PNG_1X1),
        ]);

        // Small budget includes only Sheet "First", dropping "Second".
        let parsed_small = parse_ai_excel_attachment_bytes("budget.xlsx", &xlsx, 120).unwrap();
        assert!(parsed_small.truncated);
        assert_eq!(parsed_small.images.len(), 1);
        assert_eq!(parsed_small.images[0].name, "first.png");
        assert_eq!(parsed_small.images[0].sheet_name.as_deref(), Some("First"));

        // Large budget includes both sheets and attributes each image to its own sheet.
        let parsed_full = parse_ai_excel_attachment_bytes("budget.xlsx", &xlsx, 12_000).unwrap();
        assert!(!parsed_full.truncated);
        assert_eq!(parsed_full.images.len(), 2);
        assert_eq!(parsed_full.images[0].name, "first.png");
        assert_eq!(parsed_full.images[0].sheet_name.as_deref(), Some("First"));
        assert_eq!(parsed_full.images[1].name, "second.png");
        assert_eq!(parsed_full.images[1].sheet_name.as_deref(), Some("Second"));
    }

    #[test]
    fn deduplicates_repeated_picture_refs_without_false_omission_notice() {
        let xlsx = build_custom_xlsx(&[
            (
                "[Content_Types].xml",
                br#"<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/></Types>"#,
            ),
            (
                "_rels/.rels",
                br#"<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>"#,
            ),
            (
                "xl/workbook.xml",
                br#"<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Logo" sheetId="1" r:id="rId1"/></sheets></workbook>"#,
            ),
            (
                "xl/_rels/workbook.xml.rels",
                br#"<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>"#,
            ),
            (
                "xl/worksheets/sheet1.xml",
                br#"<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>ok</t></is></c></row></sheetData></worksheet>"#,
            ),
            (
                "xl/worksheets/_rels/sheet1.xml.rels",
                br#"<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/></Relationships>"#,
            ),
            (
                "xl/drawings/drawing1.xml",
                br#"<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
                  <xdr:oneCellAnchor><xdr:from><xdr:col>0</xdr:col><xdr:row>1</xdr:row></xdr:from><xdr:pic><xdr:blipFill><a:blip r:embed="rId1"/></xdr:blipFill></xdr:pic></xdr:oneCellAnchor>
                  <xdr:oneCellAnchor><xdr:from><xdr:col>1</xdr:col><xdr:row>1</xdr:row></xdr:from><xdr:pic><xdr:blipFill><a:blip r:embed="rId1"/></xdr:blipFill></xdr:pic></xdr:oneCellAnchor>
                </xdr:wsDr>"#,
            ),
            (
                "xl/drawings/_rels/drawing1.xml.rels",
                br#"<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/logo.png"/><Relationship Id="rIdExt" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="https://example.com/p.png" TargetMode="External"/></Relationships>"#,
            ),
            ("xl/media/logo.png", PNG_1X1),
        ]);

        let parsed = parse_ai_excel_attachment_bytes("dedup.xlsx", &xlsx, 12_000).unwrap();
        assert_eq!(parsed.images.len(), 1);
        assert_eq!(parsed.picture_count, 2);
        assert!(!parsed.content.contains("omitted after the image attachment budget"));
    }

    #[test]
    fn parses_valid_multi_sheet_xls_including_ministream_and_records() {
        // Build two sheets: "Orders" (SST+Continue, Number, RK, MulRk, BoolErr, Formula+String, Date)
        // and "Notes" (Label). Test both regular FAT (>=4096 B) and MiniStream (<4096 B).
        let build_biff_stream = || -> Vec<u8> {
            let mut s1 = Vec::new();
            push_biff_rec(&mut s1, 0x0809, &biff8_bof(0x0010));
            // LabelSst (0,0) -> sst[0] = "item"
            let mut lsst0 = Vec::new();
            lsst0.extend_from_slice(&0u16.to_le_bytes());
            lsst0.extend_from_slice(&0u16.to_le_bytes());
            lsst0.extend_from_slice(&0u16.to_le_bytes());
            lsst0.extend_from_slice(&0u32.to_le_bytes());
            push_biff_rec(&mut s1, 0x00FD, &lsst0);
            // LabelSst (0,1) -> sst[1] = "hello_world" (split across Continue)
            let mut lsst1 = Vec::new();
            lsst1.extend_from_slice(&0u16.to_le_bytes());
            lsst1.extend_from_slice(&1u16.to_le_bytes());
            lsst1.extend_from_slice(&0u16.to_le_bytes());
            lsst1.extend_from_slice(&1u32.to_le_bytes());
            push_biff_rec(&mut s1, 0x00FD, &lsst1);
            // Number (1,0) = 42.5
            let mut num = Vec::new();
            num.extend_from_slice(&1u16.to_le_bytes());
            num.extend_from_slice(&0u16.to_le_bytes());
            num.extend_from_slice(&0u16.to_le_bytes());
            num.extend_from_slice(&42.5f64.to_le_bytes());
            push_biff_rec(&mut s1, 0x0203, &num);
            // RK (1,1) = int 7 -> (7 << 2) | 0x02
            let mut rk = Vec::new();
            rk.extend_from_slice(&1u16.to_le_bytes());
            rk.extend_from_slice(&1u16.to_le_bytes());
            rk.extend_from_slice(&0u16.to_le_bytes());
            rk.extend_from_slice(&(((7i32 << 2) as u32) | 0x02).to_le_bytes());
            push_biff_rec(&mut s1, 0x027E, &rk);
            // MulRk (2, 0..=1) = [10, 20]
            let mut mulrk = Vec::new();
            mulrk.extend_from_slice(&2u16.to_le_bytes());
            mulrk.extend_from_slice(&0u16.to_le_bytes());
            mulrk.extend_from_slice(&0u16.to_le_bytes());
            mulrk.extend_from_slice(&(((10i32 << 2) as u32) | 0x02).to_le_bytes());
            mulrk.extend_from_slice(&0u16.to_le_bytes());
            mulrk.extend_from_slice(&(((20i32 << 2) as u32) | 0x02).to_le_bytes());
            mulrk.extend_from_slice(&1u16.to_le_bytes());
            push_biff_rec(&mut s1, 0x00BD, &mulrk);
            // BoolErr (3, 0) = true
            push_biff_rec(&mut s1, 0x0205, &[3, 0, 0, 0, 0, 0, 1, 0]);
            // Formula (3, 1) with cached string result followed by ShrFmla + String (0x0207)
            let mut fmla = vec![0u8; 20];
            fmla[0..2].copy_from_slice(&3u16.to_le_bytes());
            fmla[2..4].copy_from_slice(&1u16.to_le_bytes());
            fmla[6] = 0x00; // string marker
            fmla[12] = 0xFF;
            fmla[13] = 0xFF;
            push_biff_rec(&mut s1, 0x0006, &fmla);
            push_biff_rec(&mut s1, 0x04BC, &[0u8; 8]); // ShrFmla between Formula and String
            let mut fstr = vec![4, 0, 0]; // len=4, compressed
            fstr.extend_from_slice(b"calc");
            push_biff_rec(&mut s1, 0x0207, &fstr);
            // Nested chart substream (must not terminate worksheet early; sets has_charts)
            push_biff_rec(&mut s1, 0x0809, &biff8_bof(0x0020));
            push_biff_rec(&mut s1, 0x000A, &[]);
            // Number (4, 0) using XF 1 (builtin date format 14 = 2024-01-15 -> serial 45306)
            let mut date_num = Vec::new();
            date_num.extend_from_slice(&4u16.to_le_bytes());
            date_num.extend_from_slice(&0u16.to_le_bytes());
            date_num.extend_from_slice(&1u16.to_le_bytes()); // ixfe = 1
            date_num.extend_from_slice(&45306.0f64.to_le_bytes());
            push_biff_rec(&mut s1, 0x0203, &date_num);
            push_biff_rec(&mut s1, 0x000A, &[]);

            let mut s2 = Vec::new();
            push_biff_rec(&mut s2, 0x0809, &biff8_bof(0x0010));
            // Label (0, 0) = "second_sheet"
            let mut lbl = vec![0, 0, 0, 0, 0, 0, 12, 0, 0];
            lbl.extend_from_slice(b"second_sheet");
            push_biff_rec(&mut s2, 0x0204, &lbl);
            push_biff_rec(&mut s2, 0x000A, &[]);

            let mut globals = Vec::new();
            push_biff_rec(&mut globals, 0x0809, &biff8_bof(0x0005));
            // XF 0: General (fmt 0), XF 1: builtin date (fmt 14)
            push_biff_rec(&mut globals, 0x00E0, &[0, 0, 0, 0]);
            push_biff_rec(&mut globals, 0x00E0, &[0, 0, 14, 0]);

            // SST with 2 entries; entry 1 splits across a Continue record
            let mut sst = Vec::new();
            sst.extend_from_slice(&2u32.to_le_bytes()); // total
            sst.extend_from_slice(&2u32.to_le_bytes()); // unique
            sst.extend_from_slice(&4u16.to_le_bytes());
            sst.push(0); // compressed
            sst.extend_from_slice(b"item");
            sst.extend_from_slice(&11u16.to_le_bytes());
            sst.push(0); // compressed
            sst.extend_from_slice(b"hello"); // first 5 chars
            push_biff_rec(&mut globals, 0x00FC, &sst);
            let mut cont = vec![0u8]; // fHighByte = 0
            cont.extend_from_slice(b"_world"); // remaining 6 chars
            push_biff_rec(&mut globals, 0x003C, &cont);

            // Placeholders for 2 BoundSheet8 records so we can patch exact offsets
            let bs1_off = globals.len() + 4;
            push_biff_rec(&mut globals, 0x0085, &biff8_boundsheet(0, 0x00, "Orders"));
            let bs2_off = globals.len() + 4;
            push_biff_rec(&mut globals, 0x0085, &biff8_boundsheet(0, 0x00, "Notes"));
            push_biff_rec(&mut globals, 0x000A, &[]);

            let s1_pos = globals.len() as u32;
            let s2_pos = (globals.len() + s1.len()) as u32;
            globals[bs1_off..bs1_off + 4].copy_from_slice(&s1_pos.to_le_bytes());
            globals[bs2_off..bs2_off + 4].copy_from_slice(&s2_pos.to_le_bytes());
            globals.extend_from_slice(&s1);
            globals.extend_from_slice(&s2);
            globals
        };

        let biff = build_biff_stream();
        for use_mini_stream in [true, false] {
            let xls = wrap_in_cfb("Workbook", &biff, use_mini_stream);
            let parsed = parse_ai_excel_attachment_bytes("legacy.xls", &xls, 12_000).unwrap();
            assert_eq!(parsed.sheet_names, vec!["Orders", "Notes"]);
            assert!(parsed.has_charts);
            assert!(parsed.content.contains("Sheet: Orders"));
            assert!(parsed.content.contains("item\thello_world"));
            assert!(parsed.content.contains("42.5\t7"));
            assert!(parsed.content.contains("10\t20"));
            assert!(parsed.content.contains("true\tcalc"));
            assert!(parsed.content.contains("2024-01-15"));
            assert!(parsed.content.contains("Sheet: Notes"));
            assert!(parsed.content.contains("second_sheet"));
        }
    }

    #[test]
    fn rejects_encrypted_and_malformed_cfb_xls_files() {
        // 1. FilePass (0x002F) -> UnreadableOrPasswordProtected
        let mut enc_biff = Vec::new();
        push_biff_rec(&mut enc_biff, 0x0809, &biff8_bof(0x0005));
        push_biff_rec(&mut enc_biff, 0x002F, &[0u8; 6]);
        push_biff_rec(&mut enc_biff, 0x000A, &[]);
        let enc_xls = wrap_in_cfb("Workbook", &enc_biff, true);
        assert_eq!(
            parse_ai_excel_attachment_bytes("pw.xls", &enc_xls, 12_000).unwrap_err(),
            AiExcelAttachmentError::UnreadableOrPasswordProtected
        );

        // 2. EncryptedPackage directory entry -> UnreadableOrPasswordProtected
        let enc_pkg = wrap_in_cfb("EncryptedPackage", &[1, 2, 3, 4], true);
        assert_eq!(
            parse_ai_excel_attachment_bytes("encpkg.xls", &enc_pkg, 12_000).unwrap_err(),
            AiExcelAttachmentError::UnreadableOrPasswordProtected
        );

        // 3. Rho-shaped cyclic FAT (sector 1 -> sector 1) -> ParseFailed (no infinite loop)
        let mut cyclic = wrap_in_cfb("Workbook", &[0u8; 64], false);
        // Sector 0 is at offset 512..1024; patch FAT[1] (dir sector) to point back to 1
        cyclic[512 + 4..512 + 8].copy_from_slice(&1u32.to_le_bytes());
        assert!(matches!(
            parse_ai_excel_attachment_bytes("cyclic.xls", &cyclic, 12_000),
            Err(AiExcelAttachmentError::ParseFailed(_))
        ));

        // 4. Forged huge num_fat_sectors + cyclic DIFAT -> ParseFailed (bounded alloc)
        let mut huge_hdr = wrap_in_cfb("Workbook", &[0u8; 64], false);
        huge_hdr[44..48].copy_from_slice(&0xFFFF_FFFFu32.to_le_bytes()); // num_fat_sectors
        huge_hdr[68..72].copy_from_slice(&0u32.to_le_bytes()); // first_difat_sector = 0
        huge_hdr[72..76].copy_from_slice(&1000u32.to_le_bytes()); // num_difat_sectors
                                                                  // Point sector 0's last u32 back to 0 (self-loop DIFAT)
        huge_hdr[512 + 508..512 + 512].copy_from_slice(&0u32.to_le_bytes());
        assert!(matches!(
            parse_ai_excel_attachment_bytes("difat.xls", &huge_hdr, 12_000),
            Err(AiExcelAttachmentError::ParseFailed(_))
        ));
    }

    #[test]
    fn request_prefers_path_and_strips_directories() {
        let bytes = build_xlsx_workbook(&worksheet("Sheet1", &["id"], vec![vec![json!("ok")]])).unwrap();
        let (_dir, path) = write_temp("from-path.xlsx", &bytes);
        let parsed = parse_ai_excel_attachment(&AiExcelAttachmentParseRequest {
            name: "/tmp/from-path.xlsx".to_string(),
            path: Some(path.to_string_lossy().into_owned()),
            bytes: None,
            max_chars: 12_000,
        })
        .unwrap();
        assert_eq!(parsed.name, "from-path.xlsx");
        assert!(parsed.content.contains("ok"));
    }

    #[test]
    fn parse_drawing_anchors_handles_mixed_unprefixed_absolute_and_chart_names() {
        let xml = r#"
        <wsDr xmlns="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"
              xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
          <twoCellAnchor>
            <from><col>2</col><row>1</row></from>
            <pic><nvPicPr><cNvPr id="1" name="org_chart.png"/></nvPicPr><blipFill><blip r:embed="rId1"/></blipFill></pic>
          </twoCellAnchor>
          <oneCellAnchor>
            <from><col>3</col><row>4</row></from>
            <pic><nvPicPr><cNvPr id="2" name="logo.png"/></nvPicPr><blipFill><blip r:embed="rId2"/></blipFill></pic>
          </oneCellAnchor>
          <absoluteAnchor>
            <pic><nvPicPr><cNvPr id="3" name="floating.png"/></nvPicPr><blipFill><blip r:link="rIdExternal"/></blipFill></pic>
          </absoluteAnchor>
        </wsDr>
        "#;
        let summary = parse_drawing_anchors(xml);
        assert_eq!(summary.picture_count, 3);
        assert!(summary.picture_cells.contains(&(1, 2)));
        assert!(summary.picture_cells.contains(&(4, 3)));
        assert_eq!(summary.blip_rids, vec!["rId1", "rId2"], "r:link must not be captured as r:embed");
        assert!(!summary.has_charts, "filename containing 'chart' must not trigger has_charts");

        let chart_xml = r#"
        <xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"
                  xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart">
          <xdr:twoCellAnchor>
            <xdr:graphicFrame><c:chart/></xdr:graphicFrame>
          </xdr:twoCellAnchor>
        </xdr:wsDr>
        "#;
        let chart_summary = parse_drawing_anchors(chart_xml);
        assert!(chart_summary.has_charts);
        assert_eq!(chart_summary.picture_count, 0);
    }

    #[test]
    fn resolve_xl_target_normalizes_backslashes_and_xl_prefix() {
        assert_eq!(resolve_xl_target("xl", "xl/worksheets/sheet1.xml"), "xl/worksheets/sheet1.xml");
        assert_eq!(resolve_xl_target("xl", r"worksheets\sheet1.xml"), "xl/worksheets/sheet1.xml");
        assert_eq!(resolve_xl_target("xl/worksheets", "../drawings/drawing1.xml"), "xl/drawings/drawing1.xml");
        assert_eq!(resolve_xl_target("xl", "/xl/worksheets/sheet2.xml"), "xl/worksheets/sheet2.xml");
    }

    #[test]
    fn sparse_extreme_cell_coordinates_do_not_oom() {
        let xlsx = build_custom_xlsx(&[
            (
                "[Content_Types].xml",
                br#"<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>"#,
            ),
            (
                "_rels/.rels",
                br#"<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>"#,
            ),
            (
                "xl/workbook.xml",
                br#"<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sparse" sheetId="1" r:id="rId1"/></sheets></workbook>"#,
            ),
            (
                "xl/_rels/workbook.xml.rels",
                br#"<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>"#,
            ),
            (
                "xl/worksheets/sheet1.xml",
                br#"<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>safe</t></is></c></row><row r="1048576"><c r="XFD1048576" t="inlineStr"><is><t>far</t></is></c></row></sheetData></worksheet>"#,
            ),
        ]);
        let parsed = parse_ai_excel_attachment_bytes("sparse.xlsx", &xlsx, 12_000).unwrap();
        assert!(parsed.truncated);
        assert!(parsed.content.contains("safe"));
        assert!(!parsed.content.contains("far"));
    }

    #[test]
    fn preserves_trailing_chart_notice_under_truncation() {
        let mut sheet_rows = String::from(
            r#"<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>"#,
        );
        for row in 1..=60 {
            sheet_rows.push_str(&format!(
                r#"<row r="{row}"><c r="A{row}" t="inlineStr"><is><t>row-{row}-xxxxxxxxxxxxxxxxxxxxxxxxxxxx</t></is></c></row>"#
            ));
        }
        sheet_rows.push_str("</sheetData></worksheet>");

        let xlsx = build_custom_xlsx(&[
            (
                "[Content_Types].xml",
                br#"<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>"#,
            ),
            (
                "_rels/.rels",
                br#"<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>"#,
            ),
            (
                "xl/workbook.xml",
                br#"<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Metrics" sheetId="1" r:id="rId1"/></sheets></workbook>"#,
            ),
            (
                "xl/_rels/workbook.xml.rels",
                br#"<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>"#,
            ),
            ("xl/worksheets/sheet1.xml", sheet_rows.as_bytes()),
            ("xl/charts/chart1.xml", b"<c:chartSpace/>"),
        ]);

        let parsed = parse_ai_excel_attachment_bytes("charted.xlsx", &xlsx, 220).unwrap();
        assert!(parsed.truncated);
        assert!(parsed.has_charts);
        assert!(utf16_len(&parsed.content) <= 220);
        assert!(parsed
            .content
            .ends_with("[Workbook contains charts; chart drawings are omitted. Cell values are included.]"));
    }

    #[test]
    fn preserves_quotes_and_places_pictures_above_or_left_of_data() {
        let mut pics = HashSet::new();
        pics.insert((0, 0)); // above and left of data at (2, 2)
        pics.insert((2, 2)); // on same cell as quoted text
        let grid = assemble_sheet_grid_bounded(
            vec![(2, 2, SheetCell { text: "\"hello\"".to_string(), force_quote: true })],
            &pics,
            false,
            AI_EXCEL_ATTACHMENT_MAX_ROWS_PER_SHEET,
        );
        assert!(!grid.truncated);
        assert_eq!(grid.rows.len(), 3);
        assert_eq!(grid.rows[0][0].text, "[image]");
        assert_eq!(grid.rows[2][2].text, "\"hello\" [image]");
        assert_eq!(escape_tsv_cell_entry(&grid.rows[2][2]), "\"\"\"hello\"\" [image]\"");
    }

    #[test]
    fn rejects_zip_with_too_many_entries() {
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut zip = zip::ZipWriter::new(&mut cursor);
            let options = zip::write::SimpleFileOptions::default();
            for i in 0..=AI_EXCEL_ZIP_MAX_ENTRIES {
                zip.start_file(format!("f/{i}.txt"), options).unwrap();
            }
            zip.finish().unwrap();
        }
        let err = parse_ai_excel_attachment_bytes("bomb.xlsx", &cursor.into_inner(), 12_000).unwrap_err();
        assert!(matches!(err, AiExcelAttachmentError::ParseFailed(_)));
    }
}
