//! Parse Excel workbooks into bounded tabular text for AI chat attachments.
//!
//! Issue #17801: AI chat can attach `.xlsx` / `.xls`. Cell values, sheet names,
//! and headers are serialized as TSV. Embedded pictures are marked in the grid
//! and, when possible, returned as image payloads. Charts and other drawings
//! are detected and noted; they are not rendered.

use std::collections::{HashMap, HashSet};
use std::fmt;
use std::fs::File;
use std::io::{Cursor, Read};
use std::path::Path;

use base64::Engine;
use calamine::{open_workbook_from_rs, Data, DataRef, Reader, Xls, Xlsx, XlsxError};
use quick_xml::events::{BytesStart, Event};
use quick_xml::Reader as XmlReader;
use serde::{Deserialize, Serialize};

use crate::table_import::xlsx_cell_label;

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
        let media = inspect_xlsx_media_from_bytes(bytes)?;
        let mut workbook: Xlsx<Cursor<&[u8]>> = open_workbook_from_rs(Cursor::new(bytes))
            .map_err(|_| AiExcelAttachmentError::ParseFailed("Could not parse the Excel workbook".to_string()))?;
        let sheet_names = workbook.sheet_names().to_vec();
        let read_sheet = |sheet_name: &str, picture_cells: &HashSet<(usize, usize)>| {
            read_xlsx_sheet_grid(&mut workbook, sheet_name, picture_cells)
        };
        serialize_workbook(name, size_bytes, sheet_names, media, max_chars, read_sheet)
    } else {
        let media = XlsxMedia::default();
        let mut workbook: Xls<Cursor<&[u8]>> = open_workbook_from_rs(Cursor::new(bytes))
            .map_err(|_| AiExcelAttachmentError::ParseFailed("Could not parse the Excel workbook".to_string()))?;
        let sheet_names = workbook.sheet_names().to_vec();
        let read_sheet = |sheet_name: &str, picture_cells: &HashSet<(usize, usize)>| {
            read_xls_sheet_grid(&mut workbook, sheet_name, picture_cells)
        };
        serialize_workbook(name, size_bytes, sheet_names, media, max_chars, read_sheet)
    }
}

struct SheetGrid {
    rows: Vec<Vec<String>>,
    has_text: bool,
    truncated: bool,
}

fn read_xlsx_sheet_grid(
    workbook: &mut Xlsx<Cursor<&[u8]>>,
    sheet_name: &str,
    picture_cells: &HashSet<(usize, usize)>,
) -> Result<SheetGrid, AiExcelAttachmentError> {
    let mut cells = Vec::new();
    let mut first_data_row: Option<usize> = None;
    let mut min_data_col: Option<usize> = None;
    let mut truncated = false;

    match workbook.worksheet_cells_reader(sheet_name) {
        Ok(mut reader) => {
            let mut row_kept_counts: HashMap<usize, usize> = HashMap::new();
            while let Some(cell) = reader
                .next_cell()
                .map_err(|_| AiExcelAttachmentError::ParseFailed(format!("Could not read sheet {sheet_name}")))?
            {
                if matches!(cell.get_value(), DataRef::Empty) {
                    continue;
                }
                let (row_u32, col_u32) = cell.get_position();
                let row = row_u32 as usize;
                let col = col_u32 as usize;
                let origin_row = *first_data_row.get_or_insert(row);
                if row < origin_row {
                    first_data_row = Some(row);
                } else if row.saturating_sub(origin_row) >= AI_EXCEL_ATTACHMENT_MAX_ROWS_PER_SHEET {
                    truncated = true;
                    break;
                }
                let current_min_col = *min_data_col.get_or_insert(col);
                if col < current_min_col {
                    min_data_col = Some(col);
                } else if col.saturating_sub(current_min_col) >= AI_EXCEL_ATTACHMENT_MAX_COLS {
                    truncated = true;
                    continue;
                }
                let kept_in_row = row_kept_counts.entry(row).or_insert(0);
                if *kept_in_row >= AI_EXCEL_ATTACHMENT_MAX_COLS {
                    truncated = true;
                    continue;
                }
                let value = cell_label(&Data::from(cell.get_value().clone()));
                if value.is_empty() {
                    continue;
                }
                *kept_in_row += 1;
                cells.push((row, col, value));
            }
        }
        Err(XlsxError::NotAWorksheet(_)) => {}
        Err(_) => {
            return Err(AiExcelAttachmentError::ParseFailed(format!("Could not read sheet {sheet_name}")));
        }
    }

    Ok(assemble_sheet_grid(cells, picture_cells, truncated))
}

fn read_xls_sheet_grid(
    workbook: &mut Xls<Cursor<&[u8]>>,
    sheet_name: &str,
    picture_cells: &HashSet<(usize, usize)>,
) -> Result<SheetGrid, AiExcelAttachmentError> {
    let range = workbook
        .worksheet_range(sheet_name)
        .map_err(|_| AiExcelAttachmentError::ParseFailed(format!("Could not read sheet {sheet_name}")))?;
    let (start_row, start_col) = range.start().unwrap_or((0, 0));
    let mut cells = Vec::new();
    let mut truncated = false;

    for (row_offset, row) in range.rows().enumerate() {
        if row_offset >= AI_EXCEL_ATTACHMENT_MAX_ROWS_PER_SHEET {
            truncated = true;
            break;
        }
        let abs_row = start_row as usize + row_offset;
        if row.len() > AI_EXCEL_ATTACHMENT_MAX_COLS {
            truncated = true;
        }
        for (col_offset, cell) in row.iter().take(AI_EXCEL_ATTACHMENT_MAX_COLS).enumerate() {
            let value = cell_label(cell);
            if !value.is_empty() {
                cells.push((abs_row, start_col as usize + col_offset, value));
            }
        }
    }

    Ok(assemble_sheet_grid(cells, picture_cells, truncated))
}

fn assemble_sheet_grid(
    cells: Vec<(usize, usize, String)>,
    picture_cells: &HashSet<(usize, usize)>,
    mut truncated: bool,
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

    let mut row_map: HashMap<usize, Vec<String>> = HashMap::new();
    let mut max_row_offset: Option<usize> = None;
    let mut max_col_offset: usize = 0;
    let mut has_text = false;

    for (row, col, value) in cells {
        if row < origin_row || col < origin_col {
            truncated = true;
            continue;
        }
        let row_offset = row - origin_row;
        let col_offset = col - origin_col;
        if row_offset >= AI_EXCEL_ATTACHMENT_MAX_ROWS_PER_SHEET || col_offset >= AI_EXCEL_ATTACHMENT_MAX_COLS {
            truncated = true;
            continue;
        }
        if !value.trim().is_empty() {
            has_text = true;
        }
        let entry = row_map.entry(row_offset).or_default();
        if entry.len() <= col_offset {
            entry.resize(col_offset + 1, String::new());
        }
        entry[col_offset] = value;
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
        if row_offset >= AI_EXCEL_ATTACHMENT_MAX_ROWS_PER_SHEET || col_offset >= AI_EXCEL_ATTACHMENT_MAX_COLS {
            truncated = true;
            continue;
        }
        let entry = row_map.entry(row_offset).or_default();
        if entry.len() <= col_offset {
            entry.resize(col_offset + 1, String::new());
        }
        entry[col_offset] = mark_picture_cell(&entry[col_offset]);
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
            row.resize(width, String::new());
        }
        rows.push(row);
    }

    SheetGrid { rows, has_text, truncated }
}

fn serialize_workbook<F>(
    name: &str,
    size_bytes: u64,
    sheet_names: Vec<String>,
    media: XlsxMedia,
    max_chars: usize,
    mut read_sheet: F,
) -> Result<AiExcelAttachmentParse, AiExcelAttachmentError>
where
    F: FnMut(&str, &HashSet<(usize, usize)>) -> Result<SheetGrid, AiExcelAttachmentError>,
{
    if sheet_names.is_empty() {
        return Err(AiExcelAttachmentError::EmptyWorkbook);
    }

    let sheet_limit = sheet_names.len().min(AI_EXCEL_ATTACHMENT_MAX_SHEETS);
    let omitted_sheets = sheet_names.len().saturating_sub(sheet_limit);
    let notices = build_trailing_notices(omitted_sheets, &media);
    let notices_block = notices.join("\n\n");
    let notices_units = utf16_len(&notices_block);

    // Reserve trailing-notice budget up front so chart/omission notes survive
    // truncation unless max_chars is too small to fit both content and notices.
    let sheet_budget = if notices_block.is_empty() {
        max_chars
    } else if notices_units + 2 < max_chars {
        max_chars - notices_units - 2
    } else {
        max_chars
    };

    let mut sections = Vec::new();
    let mut used_units = 0usize;
    let mut truncated = omitted_sheets > 0;
    let mut saw_text = false;
    let empty_pics = HashSet::new();

    for (sheet_index, sheet_name) in sheet_names.iter().take(sheet_limit).enumerate() {
        let sep_units = if sections.is_empty() { 0 } else { 2 };
        let remaining = sheet_budget.saturating_sub(used_units);
        if remaining <= sep_units {
            truncated = true;
            break;
        }
        let allowed = remaining - sep_units;

        let picture_cells = media.picture_cells.get(&sheet_index).unwrap_or(&empty_pics);
        let grid = read_sheet(sheet_name, picture_cells)?;
        truncated |= grid.truncated;
        if grid.has_text {
            saw_text = true;
        }

        let mut section = format!("Sheet: {sheet_name}");
        if grid.rows.iter().all(|row| row.iter().all(|cell| cell.is_empty())) {
            section.push_str("\n(empty sheet)");
        } else {
            for row in grid.rows {
                section.push('\n');
                let escaped: Vec<String> = row.iter().map(|cell| escape_tsv_cell(cell)).collect();
                section.push_str(&escaped.join("\t"));
            }
        }

        let section_units = utf16_len(&section);
        if section_units > allowed {
            section = truncate_utf16(&section, allowed);
            truncated = true;
            if !section.is_empty() {
                sections.push(section);
            }
            break;
        }
        used_units += sep_units + section_units;
        sections.push(section);
    }

    if !notices_block.is_empty() {
        sections.push(notices_block);
    }

    let mut content = sections.join("\n\n");
    if utf16_len(&content) > max_chars {
        content = truncate_utf16(&content, max_chars);
        truncated = true;
    }
    if !saw_text && media.picture_count == 0 && !media.has_charts {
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
        has_pictures: media.picture_count > 0,
        picture_count: media.picture_count,
        has_charts: media.has_charts,
        images: media.images,
    })
}

fn build_trailing_notices(omitted_sheets: usize, media: &XlsxMedia) -> Vec<String> {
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
    } else if media.picture_count > media.images.len() {
        notices.push(format!(
            "[{} embedded picture(s) omitted after the image attachment budget.]",
            media.picture_count - media.images.len()
        ));
    }
    notices
}

#[derive(Default)]
struct XlsxMedia {
    picture_cells: HashMap<usize, HashSet<(usize, usize)>>,
    picture_count: usize,
    has_charts: bool,
    images: Vec<AiExcelAttachmentImage>,
}

fn inspect_xlsx_media_from_bytes(bytes: &[u8]) -> Result<XlsxMedia, AiExcelAttachmentError> {
    let mut zip = zip::ZipArchive::new(Cursor::new(bytes))
        .map_err(|_| AiExcelAttachmentError::ParseFailed("Could not parse the Excel workbook".to_string()))?;
    if zip.len() > AI_EXCEL_ZIP_MAX_ENTRIES {
        return Err(AiExcelAttachmentError::ParseFailed("The Excel workbook has too many archive entries".to_string()));
    }

    let mut total_uncompressed: u64 = 0;
    let mut entry_names: Vec<(String, String)> = Vec::with_capacity(zip.len());
    for index in 0..zip.len() {
        let entry = zip
            .by_index_raw(index)
            .map_err(|_| AiExcelAttachmentError::ParseFailed("Could not parse the Excel workbook".to_string()))?;
        let raw_name = entry.name().to_string();
        let norm_name = raw_name.replace('\\', "/");
        let size = entry.size();
        if is_critical_xlsx_xml(&norm_name) && size > AI_EXCEL_ZIP_MAX_CRITICAL_XML_BYTES {
            return Err(AiExcelAttachmentError::ParseFailed(
                "The Excel workbook XML metadata is too large".to_string(),
            ));
        }
        total_uncompressed = total_uncompressed.saturating_add(size);
        if total_uncompressed > AI_EXCEL_ZIP_MAX_TOTAL_UNCOMPRESSED_BYTES {
            return Err(AiExcelAttachmentError::ParseFailed(
                "The Excel workbook uncompressed size is too large".to_string(),
            ));
        }
        entry_names.push((raw_name, norm_name));
    }

    let mut media = XlsxMedia::default();
    let mut image_bytes_total = 0usize;

    media.has_charts = entry_names.iter().any(|(_, norm)| norm.starts_with("xl/charts/") && !norm.ends_with('/'));

    let drawing_paths = worksheet_drawing_paths(&mut zip);
    for (sheet_index, drawing_path) in drawing_paths.into_iter().enumerate().take(AI_EXCEL_ATTACHMENT_MAX_SHEETS) {
        let Some(drawing_path) = drawing_path else {
            continue;
        };
        if let Ok(xml) = read_zip_text(&mut zip, &drawing_path) {
            let summary = parse_drawing_anchors(&xml);
            media.has_charts |= summary.has_charts;
            media.picture_count += summary.picture_count;
            if !summary.picture_cells.is_empty() {
                media.picture_cells.insert(sheet_index, summary.picture_cells);
            }
        }
    }

    let mut media_entries: Vec<(String, String)> =
        entry_names.into_iter().filter(|(_, norm)| norm.starts_with("xl/media/") && !norm.ends_with('/')).collect();
    media_entries.sort_by(|a, b| a.1.cmp(&b.1));
    if media.picture_count == 0 {
        media.picture_count = media_entries.len();
    }

    for (raw_name, norm_name) in media_entries {
        if media.images.len() >= AI_EXCEL_ATTACHMENT_MAX_IMAGES {
            break;
        }
        let Some(media_type) = image_media_type(&norm_name) else {
            continue;
        };
        let Ok(img_bytes) = read_zip_bytes(&mut zip, &raw_name, AI_EXCEL_ATTACHMENT_MAX_IMAGE_BYTES) else {
            continue;
        };
        if img_bytes.is_empty() {
            continue;
        }
        if image_bytes_total + img_bytes.len() > AI_EXCEL_ATTACHMENT_MAX_IMAGE_TOTAL_BYTES {
            continue;
        }
        image_bytes_total += img_bytes.len();
        media.images.push(AiExcelAttachmentImage {
            name: basename(&norm_name),
            media_type: media_type.to_string(),
            data: base64::engine::general_purpose::STANDARD.encode(&img_bytes),
            size_bytes: img_bytes.len(),
        });
    }
    media.picture_count = media.picture_count.max(media.images.len());

    Ok(media)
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

fn worksheet_drawing_paths<R: Read + std::io::Seek>(zip: &mut zip::ZipArchive<R>) -> Vec<Option<String>> {
    let Ok(workbook_xml) = read_zip_text(zip, "xl/workbook.xml") else {
        return (1..=AI_EXCEL_ATTACHMENT_MAX_SHEETS)
            .map(|index| Some(format!("xl/drawings/drawing{index}.xml")))
            .collect();
    };
    let workbook_rels = read_zip_text(zip, "xl/_rels/workbook.xml.rels").unwrap_or_default();
    let mut paths = Vec::new();
    for sheet_rid in workbook_sheet_rids(&workbook_xml) {
        let Some(sheet_target) = relationship_target(&workbook_rels, &sheet_rid) else {
            paths.push(None);
            continue;
        };
        let sheet_path = resolve_xl_target("xl", &sheet_target);
        let rels_path = sheet_rels_path(&sheet_path);
        let Ok(sheet_rels) = read_zip_text(zip, &rels_path) else {
            paths.push(None);
            continue;
        };
        paths.push(
            drawing_target_from_rels(&sheet_rels).map(|target| resolve_xl_target(&sheet_dir(&sheet_path), &target)),
        );
    }
    if paths.is_empty() {
        return (1..=AI_EXCEL_ATTACHMENT_MAX_SHEETS)
            .map(|index| Some(format!("xl/drawings/drawing{index}.xml")))
            .collect();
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

fn relationship_target(rels_xml: &str, rid: &str) -> Option<String> {
    let mut reader = XmlReader::from_str(rels_xml);
    let mut buf = Vec::new();
    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref elem) | Event::Empty(ref elem))
                if local_name_eq(elem.name().as_ref(), b"Relationship") =>
            {
                let decoder = reader.decoder();
                if xml_attr_local(decoder, elem, b"Id").as_deref() == Some(rid) {
                    return xml_attr_local(decoder, elem, b"Target");
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    None
}

fn drawing_target_from_rels(rels_xml: &str) -> Option<String> {
    let mut reader = XmlReader::from_str(rels_xml);
    let mut buf = Vec::new();
    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref elem) | Event::Empty(ref elem))
                if local_name_eq(elem.name().as_ref(), b"Relationship") =>
            {
                let decoder = reader.decoder();
                if xml_attr_local(decoder, elem, b"Type").is_some_and(|value| value.ends_with("/drawing")) {
                    return xml_attr_local(decoder, elem, b"Target");
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    None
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
                    }
                }
                if local_name_eq(raw, b"chart") || local_name_eq(raw, b"graphicFrame") {
                    summary.has_charts = true;
                }
            }
            Ok(Event::Empty(ref elem)) => {
                let name = elem.name();
                let raw = name.as_ref();
                if active_anchor.is_some() && local_name_eq(raw, b"pic") {
                    anchor_pics += 1;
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
                if let Some(kind) = AnchorKind::from_name(raw) {
                    if active_anchor == Some(kind) {
                        if anchor_pics > 0 {
                            summary.picture_count += anchor_pics;
                            if let (Some(row), Some(col)) = (anchor_row, anchor_col) {
                                summary.picture_cells.insert((row, col));
                            }
                        }
                        active_anchor = None;
                        in_from = false;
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

fn cell_label(cell: &Data) -> String {
    xlsx_cell_label(cell)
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

fn escape_tsv_cell(value: &str) -> String {
    if value.contains(['\t', '\n', '\r', '"']) {
        format!("\"{}\"", value.replace('"', "\"\""))
    } else {
        value.to_string()
    }
}

fn utf16_len(value: &str) -> usize {
    value.encode_utf16().count()
}

fn truncate_utf16(value: &str, max_units: usize) -> String {
    let mut out = String::new();
    let mut used = 0usize;
    for ch in value.chars() {
        let len = ch.len_utf16();
        if used + len > max_units {
            break;
        }
        out.push(ch);
        used += len;
    }
    out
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
    fn marks_bytea_png_cells_and_extracts_images() {
        // 1x1 PNG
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
        assert!(!parsed.images[0].data.is_empty());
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
        <wsDr xmlns="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing">
          <twoCellAnchor>
            <from><col>2</col><row>1</row></from>
            <pic><nvPicPr><cNvPr id="1" name="org_chart.png"/></nvPicPr></pic>
          </twoCellAnchor>
          <oneCellAnchor>
            <from><col>3</col><row>4</row></from>
            <pic><nvPicPr><cNvPr id="2" name="logo.png"/></nvPicPr></pic>
          </oneCellAnchor>
          <absoluteAnchor>
            <pic><nvPicPr><cNvPr id="3" name="floating.png"/></nvPicPr></pic>
          </absoluteAnchor>
        </wsDr>
        "#;
        let summary = parse_drawing_anchors(xml);
        assert_eq!(summary.picture_count, 3);
        assert!(summary.picture_cells.contains(&(1, 2)));
        assert!(summary.picture_cells.contains(&(4, 3)));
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
        let grid = assemble_sheet_grid(vec![(2, 2, "\"hello\"".to_string())], &pics, false);
        assert!(!grid.truncated);
        assert_eq!(grid.rows.len(), 3);
        assert_eq!(grid.rows[0][0], "[image]");
        assert_eq!(grid.rows[2][2], "\"hello\" [image]");
        assert_eq!(escape_tsv_cell(&grid.rows[2][2]), "\"\"\"hello\"\" [image]\"");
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
