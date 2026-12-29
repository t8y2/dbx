//! Bounded streaming OLE2/CFB + BIFF8/BIFF5 `.xls` reader for AI attachments.
//!
//! `calamine::Xls` eagerly parses every worksheet into dense `Range::from_sparse`
//! grids and trusts header capacities/dimensions, which lets sparse coordinates
//! or repeated long shared strings allocate hundreds of megabytes to gigabytes
//! before any row/col/character cap runs. This module reads the OLE2 `Workbook`
//! (or `Book`) stream with cycle-checked FAT/MiniFAT bounds and streams cell
//! records straight into a caller-supplied callback, stopping as soon as the
//! attachment's row, column, or UTF-16 character budget is exhausted.

use std::collections::HashMap;
use std::ops::ControlFlow;

use calamine::{CellErrorType, DataRef, ExcelDateTime, ExcelDateTimeType};
use encoding_rs::Encoding;

use super::excel_attachment::{AiExcelAttachmentError, AI_EXCEL_ATTACHMENT_MAX_CHARS, AI_EXCEL_ATTACHMENT_MAX_SHEETS};

const OLE_MAGIC: &[u8] = &[0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1];
const MAX_REG_SECT: u32 = 0xFFFF_FFFA;
const ENDOFCHAIN: u32 = 0xFFFF_FFFE;
const FREESECT: u32 = 0xFFFF_FFFF;
const MAX_SST_TOTAL_BYTES: usize = 32 * 1024 * 1024;
const MAX_SST_ENTRIES: usize = 500_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum BiffVersion {
    Biff5,
    Biff8,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum CellFormat {
    Other,
    DateTime,
    TimeDelta,
}

pub(super) struct XlsSheetMeta {
    pub(super) name: String,
    pub(super) offset: usize,
    pub(super) is_worksheet: bool,
}

pub(super) struct BoundedXlsWorkbook {
    stream: Vec<u8>,
    version: BiffVersion,
    encoding: &'static Encoding,
    is_1904: bool,
    xf_formats: Vec<CellFormat>,
    sst: Vec<String>,
    sheets: Vec<XlsSheetMeta>,
    pub(super) has_charts: bool,
}

impl BoundedXlsWorkbook {
    pub(super) fn open(bytes: &[u8]) -> Result<Self, AiExcelAttachmentError> {
        let stream = extract_workbook_stream(bytes)?;
        parse_globals(stream)
    }

    pub(super) fn sheet_names(&self) -> Vec<String> {
        self.sheets.iter().map(|s| s.name.clone()).collect()
    }

    pub(super) fn stream_sheet_cells<F>(&mut self, sheet_index: usize, mut on_cell: F)
    where
        F: FnMut(usize, usize, &DataRef<'_>) -> ControlFlow<()>,
    {
        let Some(sheet) = self.sheets.get(sheet_index) else {
            return;
        };
        if !sheet.is_worksheet || sheet.offset >= self.stream.len() {
            return;
        }
        let mut cursor = BiffCursor::new(&self.stream[sheet.offset..]);
        let mut bof_depth: usize = 0;
        let mut pending_formula_pos: Option<(usize, usize)> = None;
        let mut saw_chart_substream = false;

        while let Some((typ, data)) = cursor.next_record() {
            match typ {
                0x0809 | 0x0009 | 0x0209 | 0x0409 => {
                    bof_depth = bof_depth.saturating_add(1);
                    if bof_depth > 1 && data.len() >= 4 && read_u16_le(data, 2) == 0x0020 {
                        saw_chart_substream = true;
                    }
                    continue;
                }
                0x000A => {
                    if bof_depth <= 1 {
                        break;
                    }
                    bof_depth -= 1;
                    continue;
                }
                _ if bof_depth > 1 => continue,
                // Ignore Dimensions (0x0200), ShrFmla (0x04BC), Array (0x0221) without
                // disturbing pending_formula_pos or pre-allocating grids.
                0x0200 | 0x04BC | 0x0221 => continue,
                0x0207 => {
                    // Formula cached string result
                    let Some((row, col)) = pending_formula_pos.take() else {
                        continue;
                    };
                    let continues = cursor.collect_continues();
                    if let Some(text) =
                        decode_biff_string_with_continues(data, &continues, self.version, self.encoding, false)
                    {
                        if !text.is_empty() && on_cell(row, col, &DataRef::String(text)).is_break() {
                            break;
                        }
                    }
                    continue;
                }
                _ => {
                    pending_formula_pos = None;
                }
            }

            match typ {
                0x0203 => {
                    // Number
                    if data.len() < 14 {
                        continue;
                    }
                    let row = read_u16_le(data, 0) as usize;
                    let col = read_u16_le(data, 2) as usize;
                    let ixfe = read_u16_le(data, 4) as usize;
                    let val = f64::from_le_bytes(data[6..14].try_into().unwrap());
                    let cell = format_numeric_ref(val, self.xf_format(ixfe), self.is_1904);
                    if on_cell(row, col, &cell).is_break() {
                        break;
                    }
                }
                0x027E => {
                    // RK
                    if data.len() < 10 {
                        continue;
                    }
                    let row = read_u16_le(data, 0) as usize;
                    let col = read_u16_le(data, 2) as usize;
                    let ixfe = read_u16_le(data, 4) as usize;
                    let rk = read_u32_le(data, 6);
                    let cell = decode_rk_ref(rk, self.xf_format(ixfe), self.is_1904);
                    if on_cell(row, col, &cell).is_break() {
                        break;
                    }
                }
                0x00BD => {
                    // MulRk
                    if data.len() < 6 {
                        continue;
                    }
                    let row = read_u16_le(data, 0) as usize;
                    let col_first = read_u16_le(data, 2) as usize;
                    let col_last = read_u16_le(data, data.len() - 2) as usize;
                    if col_last < col_first {
                        continue;
                    }
                    let count = col_last - col_first + 1;
                    let needed = 4usize.saturating_add(count.saturating_mul(6)).saturating_add(2);
                    if data.len() < needed {
                        continue;
                    }
                    let mut broke = false;
                    for i in 0..count {
                        let off = 4 + i * 6;
                        let ixfe = read_u16_le(data, off) as usize;
                        let rk = read_u32_le(data, off + 2);
                        let cell = decode_rk_ref(rk, self.xf_format(ixfe), self.is_1904);
                        if on_cell(row, col_first + i, &cell).is_break() {
                            broke = true;
                            break;
                        }
                    }
                    if broke {
                        break;
                    }
                }
                0x00FD => {
                    // LabelSst — zero-copy borrow into `self.sst`
                    if data.len() < 10 {
                        continue;
                    }
                    let row = read_u16_le(data, 0) as usize;
                    let col = read_u16_le(data, 2) as usize;
                    let isst = read_u32_le(data, 6) as usize;
                    if let Some(s) = self.sst.get(isst) {
                        if !s.is_empty() && on_cell(row, col, &DataRef::SharedString(s.as_str())).is_break() {
                            break;
                        }
                    }
                }
                0x0204 | 0x00D6 => {
                    // Label / RString
                    if data.len() < 8 {
                        continue;
                    }
                    let row = read_u16_le(data, 0) as usize;
                    let col = read_u16_le(data, 2) as usize;
                    if let Some(text) =
                        decode_biff_string_with_continues(&data[6..], &[], self.version, self.encoding, typ == 0x00D6)
                    {
                        if !text.is_empty() && on_cell(row, col, &DataRef::String(text)).is_break() {
                            break;
                        }
                    }
                }
                0x0205 => {
                    // BoolErr
                    if data.len() < 8 {
                        continue;
                    }
                    let row = read_u16_le(data, 0) as usize;
                    let col = read_u16_le(data, 2) as usize;
                    let val = data[6];
                    let is_err = data[7];
                    let cell = if is_err == 0 { DataRef::Bool(val != 0) } else { DataRef::Error(biff_cell_error(val)) };
                    if on_cell(row, col, &cell).is_break() {
                        break;
                    }
                }
                0x0006 => {
                    // Formula cached value (skip RPN bytecode completely)
                    if data.len() < 14 {
                        continue;
                    }
                    let row = read_u16_le(data, 0) as usize;
                    let col = read_u16_le(data, 2) as usize;
                    let ixfe = read_u16_le(data, 4) as usize;
                    let result = &data[6..14];
                    if result[6] == 0xFF && result[7] == 0xFF {
                        match result[0] {
                            0 => {
                                pending_formula_pos = Some((row, col));
                            }
                            1 => {
                                if on_cell(row, col, &DataRef::Bool(result[2] != 0)).is_break() {
                                    break;
                                }
                            }
                            2 => {
                                if on_cell(row, col, &DataRef::Error(biff_cell_error(result[2]))).is_break() {
                                    break;
                                }
                            }
                            _ => {}
                        }
                    } else {
                        let val = f64::from_le_bytes(result.try_into().unwrap());
                        let cell = format_numeric_ref(val, self.xf_format(ixfe), self.is_1904);
                        if on_cell(row, col, &cell).is_break() {
                            break;
                        }
                    }
                }
                _ => {}
            }
        }

        if saw_chart_substream {
            self.has_charts = true;
        }
    }

    fn xf_format(&self, ixfe: usize) -> CellFormat {
        self.xf_formats.get(ixfe).copied().unwrap_or(CellFormat::Other)
    }
}

// ---------------------------------------------------------------------------
// Bounded OLE2 / Compound File Binary (CFB) extractor
// ---------------------------------------------------------------------------

fn parse_err() -> AiExcelAttachmentError {
    AiExcelAttachmentError::ParseFailed("Could not parse the Excel workbook".to_string())
}

fn extract_workbook_stream(bytes: &[u8]) -> Result<Vec<u8>, AiExcelAttachmentError> {
    if bytes.len() < 512 || !bytes.starts_with(OLE_MAGIC) {
        return Err(AiExcelAttachmentError::UnreadableOrPasswordProtected);
    }
    if read_u16_le(bytes, 28) != 0xFFFE {
        return Err(parse_err());
    }
    let major_version = read_u16_le(bytes, 26);
    let sector_shift = read_u16_le(bytes, 30);
    let mini_sector_shift = read_u16_le(bytes, 32);

    let sector_size: usize = match (major_version, sector_shift) {
        (3, 9) => 512,
        (4, 12) => 4096,
        _ => return Err(parse_err()),
    };
    if mini_sector_shift != 6 || bytes.len() < sector_size {
        return Err(parse_err());
    }
    let mini_sector_size: usize = 64;
    let total_sectors = (bytes.len() - sector_size).div_ceil(sector_size);
    if total_sectors == 0 {
        return Err(parse_err());
    }

    let num_fat_sectors = read_u32_le(bytes, 44) as usize;
    if num_fat_sectors == 0 {
        return Err(parse_err());
    }
    let first_dir_sector = read_u32_le(bytes, 48);
    let mini_stream_cutoff = read_u32_le(bytes, 56).max(64) as u64;
    let first_minifat_sector = read_u32_le(bytes, 60);
    let num_minifat_sectors = read_u32_le(bytes, 64) as usize;
    let first_difat_sector = read_u32_le(bytes, 68);
    let num_difat_sectors = read_u32_le(bytes, 72) as usize;

    // Collect FAT sector IDs from header DIFAT (109 entries) + DIFAT chain (cycle-checked).
    let mut fat_sector_ids = Vec::with_capacity(num_fat_sectors.min(total_sectors));
    let mut seen_fat_sector = vec![false; total_sectors];
    for i in 0..109 {
        let sid = read_u32_le(bytes, 76 + i * 4);
        if sid == FREESECT || sid == ENDOFCHAIN {
            continue;
        }
        let idx = sid as usize;
        if idx >= total_sectors {
            return Err(parse_err());
        }
        if !seen_fat_sector[idx] {
            seen_fat_sector[idx] = true;
            fat_sector_ids.push(sid);
            if fat_sector_ids.len() >= num_fat_sectors.min(total_sectors) {
                break;
            }
        }
    }

    if num_difat_sectors > 0 && first_difat_sector != ENDOFCHAIN && first_difat_sector != FREESECT {
        let entries_per_difat = (sector_size / 4).saturating_sub(1);
        let mut difat_visited = vec![false; total_sectors];
        let mut cur = first_difat_sector;
        let mut steps = 0usize;
        let max_steps = num_difat_sectors.min(total_sectors);
        while cur != ENDOFCHAIN && cur != FREESECT && steps < max_steps {
            let idx = cur as usize;
            if idx >= total_sectors || difat_visited[idx] {
                return Err(parse_err());
            }
            difat_visited[idx] = true;
            steps += 1;
            let sector = sector_slice(bytes, sector_size, cur).ok_or_else(parse_err)?;
            if sector.len() < sector_size {
                return Err(parse_err());
            }
            for i in 0..entries_per_difat {
                let sid = read_u32_le(sector, i * 4);
                if sid == FREESECT || sid == ENDOFCHAIN {
                    continue;
                }
                let fidx = sid as usize;
                if fidx >= total_sectors {
                    return Err(parse_err());
                }
                if !seen_fat_sector[fidx] {
                    seen_fat_sector[fidx] = true;
                    fat_sector_ids.push(sid);
                }
            }
            cur = read_u32_le(sector, entries_per_difat * 4);
        }
    }

    // Build FAT table bounded to `total_sectors` entries (at most ~160 KB for a 20 MiB file).
    let entries_per_sector = sector_size / 4;
    let mut fat = Vec::with_capacity(fat_sector_ids.len().saturating_mul(entries_per_sector).min(total_sectors));
    for sid in fat_sector_ids {
        let sector = sector_slice(bytes, sector_size, sid).ok_or_else(parse_err)?;
        let count = sector.len() / 4;
        for i in 0..count {
            if fat.len() >= total_sectors {
                break;
            }
            fat.push(read_u32_le(sector, i * 4));
        }
        if fat.len() >= total_sectors {
            break;
        }
    }

    // Read directory stream (bounded by file size).
    let dir_bytes = read_fat_chain(bytes, sector_size, total_sectors, &fat, first_dir_sector, bytes.len())?;

    let mut root_entry: Option<(u32, u64)> = None;
    let mut workbook_entry: Option<(u32, u64)> = None;
    let mut book_entry: Option<(u32, u64)> = None;

    for (entry_index, chunk) in dir_bytes.chunks_exact(128).enumerate() {
        let obj_type = chunk[66];
        if obj_type == 0 {
            continue;
        }
        let name_byte_len = (read_u16_le(chunk, 64) as usize).min(64);
        let name = decode_dir_name(&chunk[..name_byte_len]);
        let start_sector = read_u32_le(chunk, 116);
        let raw_size = u64::from_le_bytes(chunk[120..128].try_into().unwrap());
        let stream_size = if major_version == 3 { raw_size & 0xFFFF_FFFF } else { raw_size };

        if entry_index == 0 && obj_type == 5 {
            root_entry = Some((start_sector, stream_size));
        } else if obj_type == 2 {
            if name.eq_ignore_ascii_case("EncryptedPackage") {
                return Err(AiExcelAttachmentError::UnreadableOrPasswordProtected);
            } else if name.eq_ignore_ascii_case("Workbook") {
                workbook_entry = Some((start_sector, stream_size));
            } else if name.eq_ignore_ascii_case("Book") {
                book_entry = Some((start_sector, stream_size));
            }
        }
    }

    let (wb_start, wb_size) = workbook_entry.or(book_entry).ok_or_else(parse_err)?;
    if wb_size == 0 {
        return Err(AiExcelAttachmentError::EmptyWorkbook);
    }
    if wb_size > bytes.len() as u64 {
        return Err(parse_err());
    }
    let target_len = wb_size as usize;

    if wb_size < mini_stream_cutoff {
        let (root_start, root_size) = root_entry.ok_or_else(parse_err)?;
        let mini_stream_cap = (root_size.min(bytes.len() as u64)) as usize;
        let mini_stream = read_fat_chain(bytes, sector_size, total_sectors, &fat, root_start, mini_stream_cap)?;
        let minifat_cap = num_minifat_sectors.saturating_mul(sector_size).min(bytes.len());
        let minifat_bytes = read_fat_chain(bytes, sector_size, total_sectors, &fat, first_minifat_sector, minifat_cap)?;
        let total_mini_sectors = mini_stream.len() / mini_sector_size;
        let mut minifat = Vec::with_capacity((minifat_bytes.len() / 4).min(total_mini_sectors));
        for chunk in minifat_bytes.chunks_exact(4).take(total_mini_sectors) {
            minifat.push(u32::from_le_bytes(chunk.try_into().unwrap()));
        }
        read_mini_chain(&mini_stream, mini_sector_size, total_mini_sectors, &minifat, wb_start, target_len)
    } else {
        read_fat_chain(bytes, sector_size, total_sectors, &fat, wb_start, target_len)
    }
}

fn sector_slice(bytes: &[u8], sector_size: usize, sid: u32) -> Option<&[u8]> {
    let start = (sid as usize).checked_add(1)?.checked_mul(sector_size)?;
    if start >= bytes.len() {
        return None;
    }
    let end = start.saturating_add(sector_size).min(bytes.len());
    Some(&bytes[start..end])
}

fn read_fat_chain(
    bytes: &[u8],
    sector_size: usize,
    total_sectors: usize,
    fat: &[u32],
    start_sector: u32,
    max_len: usize,
) -> Result<Vec<u8>, AiExcelAttachmentError> {
    if start_sector == ENDOFCHAIN || start_sector == FREESECT || max_len == 0 {
        return Ok(Vec::new());
    }
    let mut out = Vec::with_capacity(max_len.min(sector_size.saturating_mul(16)));
    let mut visited = vec![false; total_sectors];
    let mut cur = start_sector;
    while cur != ENDOFCHAIN && cur != FREESECT && out.len() < max_len {
        if cur > MAX_REG_SECT {
            return Err(parse_err());
        }
        let idx = cur as usize;
        if idx >= total_sectors || visited[idx] {
            return Err(parse_err());
        }
        visited[idx] = true;
        let slice = sector_slice(bytes, sector_size, cur).ok_or_else(parse_err)?;
        let take = (max_len - out.len()).min(slice.len());
        out.extend_from_slice(&slice[..take]);
        if out.len() >= max_len {
            break;
        }
        cur = *fat.get(idx).ok_or_else(parse_err)?;
    }
    Ok(out)
}

fn read_mini_chain(
    mini_stream: &[u8],
    mini_sector_size: usize,
    total_mini_sectors: usize,
    minifat: &[u32],
    start_sector: u32,
    max_len: usize,
) -> Result<Vec<u8>, AiExcelAttachmentError> {
    if start_sector == ENDOFCHAIN || start_sector == FREESECT || max_len == 0 {
        return Ok(Vec::new());
    }
    let mut out = Vec::with_capacity(max_len);
    let mut visited = vec![false; total_mini_sectors];
    let mut cur = start_sector;
    while cur != ENDOFCHAIN && cur != FREESECT && out.len() < max_len {
        if cur > MAX_REG_SECT {
            return Err(parse_err());
        }
        let idx = cur as usize;
        if idx >= total_mini_sectors || visited[idx] {
            return Err(parse_err());
        }
        visited[idx] = true;
        let start = idx * mini_sector_size;
        let end = (start + mini_sector_size).min(mini_stream.len());
        let slice = &mini_stream[start..end];
        let take = (max_len - out.len()).min(slice.len());
        out.extend_from_slice(&slice[..take]);
        if out.len() >= max_len {
            break;
        }
        cur = *minifat.get(idx).ok_or_else(parse_err)?;
    }
    Ok(out)
}

fn decode_dir_name(raw: &[u8]) -> String {
    let units: Vec<u16> =
        raw.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).take_while(|&u| u != 0).collect();
    String::from_utf16_lossy(&units)
}

// ---------------------------------------------------------------------------
// BIFF8 / BIFF5 Workbook Globals & Record Utilities
// ---------------------------------------------------------------------------

struct BiffCursor<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> BiffCursor<'a> {
    fn new(buf: &'a [u8]) -> Self {
        Self { buf, pos: 0 }
    }

    fn next_record(&mut self) -> Option<(u16, &'a [u8])> {
        if self.pos.saturating_add(4) > self.buf.len() {
            return None;
        }
        let typ = read_u16_le(self.buf, self.pos);
        let len = read_u16_le(self.buf, self.pos + 2) as usize;
        let data_start = self.pos + 4;
        let data_end = data_start.checked_add(len)?;
        if data_end > self.buf.len() {
            return None;
        }
        self.pos = data_end;
        Some((typ, &self.buf[data_start..data_end]))
    }

    fn collect_continues(&mut self) -> Vec<&'a [u8]> {
        let mut continues = Vec::new();
        while self.pos.saturating_add(4) <= self.buf.len() && read_u16_le(self.buf, self.pos) == 0x003C {
            let Some((_, data)) = self.next_record() else {
                break;
            };
            continues.push(data);
        }
        continues
    }
}

fn parse_globals(stream: Vec<u8>) -> Result<BoundedXlsWorkbook, AiExcelAttachmentError> {
    let mut version = BiffVersion::Biff8;
    let mut encoding = encoding_rs::WINDOWS_1252;
    let mut is_1904 = false;
    let mut custom_formats: HashMap<u16, CellFormat> = HashMap::new();
    let mut raw_xfs: Vec<u16> = Vec::new();
    let mut sheets: Vec<XlsSheetMeta> = Vec::new();
    let mut sst: Vec<String> = Vec::new();
    let mut has_charts = false;

    {
        let mut cursor = BiffCursor::new(&stream);
        let mut saw_bof = false;
        while let Some((typ, data)) = cursor.next_record() {
            match typ {
                0x0809 | 0x0009 | 0x0209 | 0x0409 => {
                    if !saw_bof && data.len() >= 2 {
                        saw_bof = true;
                        let ver = read_u16_le(data, 0);
                        version = if ver == 0x0600 { BiffVersion::Biff8 } else { BiffVersion::Biff5 };
                    }
                }
                0x002F => {
                    // FilePass — workbook is encrypted / password-protected
                    return Err(AiExcelAttachmentError::UnreadableOrPasswordProtected);
                }
                0x0042 => {
                    // CodePage
                    if data.len() >= 2 {
                        encoding = codepage_to_encoding(read_u16_le(data, 0));
                    }
                }
                0x0022 => {
                    // Date1904
                    if data.len() >= 2 {
                        is_1904 = read_u16_le(data, 0) != 0;
                    }
                }
                0x041E => {
                    // Format
                    if data.len() >= 4 {
                        let idx = read_u16_le(data, 0);
                        let fmt_str = match version {
                            BiffVersion::Biff8 => {
                                decode_biff_string_with_continues(&data[2..], &[], version, encoding, false)
                            }
                            BiffVersion::Biff5 => decode_short_biff_string(&data[2..], version, encoding),
                        };
                        if let Some(fmt_str) = fmt_str {
                            custom_formats.insert(idx, detect_custom_number_format(&fmt_str));
                        }
                    }
                }
                0x00E0 => {
                    // XF
                    if data.len() >= 4 {
                        raw_xfs.push(read_u16_le(data, 2));
                    }
                }
                0x0085 => {
                    // BoundSheet8
                    if data.len() >= 7 {
                        let offset = read_u32_le(data, 0) as usize;
                        let dt = data[5];
                        if dt == 0x02 {
                            has_charts = true;
                        }
                        if sheets.len() < AI_EXCEL_ATTACHMENT_MAX_SHEETS.saturating_add(1024) {
                            let name = decode_short_biff_string(&data[6..], version, encoding)
                                .unwrap_or_else(|| format!("Sheet{}", sheets.len() + 1));
                            sheets.push(XlsSheetMeta { name, offset, is_worksheet: dt == 0x00 });
                        }
                    }
                }
                0x00FC => {
                    // SST (+ Continue records)
                    let continues = cursor.collect_continues();
                    sst = parse_sst_bounded(data, &continues)?;
                }
                0x000A => break,
                _ => {}
            }
        }
        if !saw_bof {
            return Err(parse_err());
        }
    }

    let xf_formats = raw_xfs
        .into_iter()
        .map(|fmt_id| custom_formats.get(&fmt_id).copied().unwrap_or_else(|| builtin_format_by_code(fmt_id)))
        .collect();

    Ok(BoundedXlsWorkbook { stream, version, encoding, is_1904, xf_formats, sst, sheets, has_charts })
}

struct ContinueReader<'a> {
    chunks: Vec<&'a [u8]>,
    chunk_idx: usize,
    offset: usize,
}

impl<'a> ContinueReader<'a> {
    fn new(first: &'a [u8], continues: &[&'a [u8]]) -> Self {
        let mut chunks = Vec::with_capacity(1 + continues.len());
        chunks.push(first);
        chunks.extend_from_slice(continues);
        Self { chunks, chunk_idx: 0, offset: 0 }
    }

    fn remaining_in_chunk(&self) -> usize {
        self.chunks.get(self.chunk_idx).map_or(0, |c| c.len().saturating_sub(self.offset))
    }

    fn advance_non_empty_chunk(&mut self) -> bool {
        while self.chunk_idx < self.chunks.len() {
            if self.offset < self.chunks[self.chunk_idx].len() {
                return true;
            }
            self.chunk_idx += 1;
            self.offset = 0;
        }
        false
    }

    fn read_u8(&mut self) -> Option<u8> {
        if !self.advance_non_empty_chunk() {
            return None;
        }
        let b = self.chunks[self.chunk_idx][self.offset];
        self.offset += 1;
        Some(b)
    }

    fn read_u16_le(&mut self) -> Option<u16> {
        let b0 = self.read_u8()?;
        let b1 = self.read_u8()?;
        Some(u16::from_le_bytes([b0, b1]))
    }

    fn read_u32_le(&mut self) -> Option<u32> {
        let b0 = self.read_u8()?;
        let b1 = self.read_u8()?;
        let b2 = self.read_u8()?;
        let b3 = self.read_u8()?;
        Some(u32::from_le_bytes([b0, b1, b2, b3]))
    }

    fn skip_bytes(&mut self, mut count: usize) -> bool {
        while count > 0 {
            if !self.advance_non_empty_chunk() {
                return false;
            }
            let avail = self.chunks[self.chunk_idx].len() - self.offset;
            let step = avail.min(count);
            self.offset += step;
            count -= step;
        }
        true
    }

    /// Decode a BIFF8 `XLUnicodeString` or `XLUnicodeRichExtendedString` across
    /// `Continue` records, retaining at most `max_utf16` UTF-16 code units in
    /// memory while still advancing cleanly past any remaining characters,
    /// formatting runs, and phonetic extension bytes.
    fn read_biff8_string(&mut self, max_utf16: usize, allow_rich_ext: bool) -> Option<String> {
        let char_count = self.read_u16_le()? as usize;
        let flags = self.read_u8()?;
        let mut is_wide = (flags & 0x01) != 0;
        let has_ext = allow_rich_ext && (flags & 0x04) != 0;
        let has_rich = allow_rich_ext && (flags & 0x08) != 0;
        let rich_runs = if has_rich { self.read_u16_le()? as usize } else { 0 };
        let ext_bytes = if has_ext { self.read_u32_le()? as usize } else { 0 };

        let mut out = String::new();
        let mut out_utf16 = 0usize;
        let mut remaining_chars = char_count;

        while remaining_chars > 0 {
            if self.remaining_in_chunk() == 0 {
                // Crossing into a Continue record: skip any empty Continue chunks,
                // then consume the mandatory 1-byte fHighByte encoding flag.
                self.chunk_idx += 1;
                self.offset = 0;
                while self.chunk_idx < self.chunks.len() && self.chunks[self.chunk_idx].is_empty() {
                    self.chunk_idx += 1;
                }
                if self.chunk_idx >= self.chunks.len() {
                    return None;
                }
                is_wide = (self.chunks[self.chunk_idx][0] & 0x01) != 0;
                self.offset = 1;
            }

            let avail = self.chunks[self.chunk_idx].len() - self.offset;
            if is_wide {
                let avail_units = avail / 2;
                if avail_units == 0 {
                    // Malformed odd trailing byte before Continue boundary.
                    return None;
                }
                let take = remaining_chars.min(avail_units);
                let slice = &self.chunks[self.chunk_idx][self.offset..self.offset + take * 2];
                if out_utf16 < max_utf16 {
                    let units_to_decode = take.min(max_utf16 - out_utf16);
                    let u16s: Vec<u16> = slice[..units_to_decode * 2]
                        .chunks_exact(2)
                        .map(|c| u16::from_le_bytes([c[0], c[1]]))
                        .collect();
                    let decoded = String::from_utf16_lossy(&u16s);
                    out_utf16 += units_to_decode;
                    out.push_str(&decoded);
                }
                self.offset += take * 2;
                remaining_chars -= take;
            } else {
                let take = remaining_chars.min(avail);
                let slice = &self.chunks[self.chunk_idx][self.offset..self.offset + take];
                if out_utf16 < max_utf16 {
                    let bytes_to_decode = take.min(max_utf16 - out_utf16);
                    for &b in &slice[..bytes_to_decode] {
                        out.push(char::from(b));
                    }
                    out_utf16 += bytes_to_decode;
                }
                self.offset += take;
                remaining_chars -= take;
            }
        }

        let trailing = rich_runs.saturating_mul(4).saturating_add(ext_bytes);
        if trailing > 0 && !self.skip_bytes(trailing) {
            return None;
        }
        Some(out)
    }
}

fn parse_sst_bounded(first: &[u8], continues: &[&[u8]]) -> Result<Vec<String>, AiExcelAttachmentError> {
    if first.len() < 8 {
        return Ok(Vec::new());
    }
    let unique_count = (read_u32_le(first, 4) as usize).min(MAX_SST_ENTRIES);
    let mut reader = ContinueReader::new(&first[8..], continues);
    let max_per_string = AI_EXCEL_ATTACHMENT_MAX_CHARS.saturating_add(1);
    let mut sst = Vec::with_capacity(unique_count.min(1024));
    let mut total_bytes = 0usize;

    for _ in 0..unique_count {
        let Some(s) = reader.read_biff8_string(max_per_string, true) else {
            break;
        };
        total_bytes = total_bytes.saturating_add(s.len());
        if total_bytes > MAX_SST_TOTAL_BYTES {
            return Err(AiExcelAttachmentError::ParseFailed(
                "The Excel workbook shared string table is too large".to_string(),
            ));
        }
        sst.push(s);
    }
    Ok(sst)
}

fn decode_short_biff_string(data: &[u8], version: BiffVersion, encoding: &'static Encoding) -> Option<String> {
    if data.is_empty() {
        return None;
    }
    let cch = data[0] as usize;
    match version {
        BiffVersion::Biff8 => {
            if data.len() < 2 {
                return None;
            }
            let is_wide = (data[1] & 0x01) != 0;
            let payload = &data[2..];
            if is_wide {
                let byte_len = cch.saturating_mul(2).min(payload.len());
                let u16s: Vec<u16> =
                    payload[..byte_len].chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
                Some(String::from_utf16_lossy(&u16s))
            } else {
                let byte_len = cch.min(payload.len());
                Some(payload[..byte_len].iter().map(|&b| char::from(b)).collect())
            }
        }
        BiffVersion::Biff5 => {
            let byte_len = cch.min(data.len() - 1);
            let (cow, _, _) = encoding.decode(&data[1..1 + byte_len]);
            Some(cow.into_owned())
        }
    }
}

fn decode_biff_string_with_continues(
    first: &[u8],
    continues: &[&[u8]],
    version: BiffVersion,
    encoding: &'static Encoding,
    allow_rich_ext: bool,
) -> Option<String> {
    let max_utf16 = AI_EXCEL_ATTACHMENT_MAX_CHARS.saturating_add(1);
    match version {
        BiffVersion::Biff8 => {
            let mut reader = ContinueReader::new(first, continues);
            reader.read_biff8_string(max_utf16, allow_rich_ext)
        }
        BiffVersion::Biff5 => {
            if first.len() < 2 {
                return None;
            }
            let cch = read_u16_le(first, 0) as usize;
            let payload = &first[2..];
            let byte_len = cch.min(payload.len()).min(max_utf16.saturating_mul(4));
            let (cow, _, _) = encoding.decode(&payload[..byte_len]);
            Some(cow.into_owned())
        }
    }
}

fn decode_rk_ref(rk: u32, format: CellFormat, is_1904: bool) -> DataRef<'static> {
    let d100 = (rk & 0x01) != 0;
    let is_int = (rk & 0x02) != 0;
    if is_int {
        let int_val = (rk as i32) >> 2;
        if d100 {
            let f = f64::from(int_val) / 100.0;
            return format_numeric_ref(f, format, is_1904);
        }
        if format == CellFormat::Other {
            return DataRef::Int(i64::from(int_val));
        }
        return format_numeric_ref(f64::from(int_val), format, is_1904);
    }
    let bits = u64::from(rk & 0xFFFF_FFFC) << 32;
    let mut f = f64::from_bits(bits);
    if d100 {
        f /= 100.0;
    }
    format_numeric_ref(f, format, is_1904)
}

fn format_numeric_ref(val: f64, format: CellFormat, is_1904: bool) -> DataRef<'static> {
    match format {
        CellFormat::DateTime => DataRef::DateTime(ExcelDateTime::new(val, ExcelDateTimeType::DateTime, is_1904)),
        CellFormat::TimeDelta => DataRef::DateTime(ExcelDateTime::new(val, ExcelDateTimeType::TimeDelta, is_1904)),
        CellFormat::Other => DataRef::Float(val),
    }
}

fn biff_cell_error(code: u8) -> CellErrorType {
    match code {
        0x00 => CellErrorType::Null,
        0x07 => CellErrorType::Div0,
        0x0F => CellErrorType::Value,
        0x17 => CellErrorType::Ref,
        0x1D => CellErrorType::Name,
        0x24 => CellErrorType::Num,
        0x2A => CellErrorType::NA,
        0x2B => CellErrorType::GettingData,
        _ => CellErrorType::Value,
    }
}

fn builtin_format_by_code(code: u16) -> CellFormat {
    match code {
        14..=22 | 27..=36 | 45..=47 | 50..=58 | 71..=81 => CellFormat::DateTime,
        _ => CellFormat::Other,
    }
}

fn detect_custom_number_format(format: &str) -> CellFormat {
    let mut escaped = false;
    let mut in_quotes = false;
    let mut in_brackets = false;
    let mut bracket_buf = String::new();
    for ch in format.chars() {
        if escaped {
            escaped = false;
            continue;
        }
        if ch == '\\' {
            escaped = true;
            continue;
        }
        if ch == '"' {
            in_quotes = !in_quotes;
            continue;
        }
        if in_quotes {
            continue;
        }
        if ch == '[' {
            in_brackets = true;
            bracket_buf.clear();
            continue;
        }
        if ch == ']' {
            in_brackets = false;
            let token = bracket_buf.to_ascii_lowercase();
            if matches!(token.as_str(), "h" | "hh" | "m" | "mm" | "s" | "ss") {
                return CellFormat::TimeDelta;
            }
            continue;
        }
        if in_brackets {
            bracket_buf.push(ch);
            continue;
        }
        match ch {
            'y' | 'Y' | 'm' | 'M' | 'd' | 'D' | 'h' | 'H' | 's' | 'S' => return CellFormat::DateTime,
            ';' => break,
            _ => {}
        }
    }
    CellFormat::Other
}

fn codepage_to_encoding(codepage: u16) -> &'static Encoding {
    match codepage {
        874 => encoding_rs::WINDOWS_874,
        932 => encoding_rs::SHIFT_JIS,
        936 => encoding_rs::GBK,
        949 => encoding_rs::EUC_KR,
        950 => encoding_rs::BIG5,
        1200 => encoding_rs::UTF_16LE,
        1250 => encoding_rs::WINDOWS_1250,
        1251 => encoding_rs::WINDOWS_1251,
        1252 => encoding_rs::WINDOWS_1252,
        1253 => encoding_rs::WINDOWS_1253,
        1254 => encoding_rs::WINDOWS_1254,
        1255 => encoding_rs::WINDOWS_1255,
        1256 => encoding_rs::WINDOWS_1256,
        1257 => encoding_rs::WINDOWS_1257,
        1258 => encoding_rs::WINDOWS_1258,
        10000 => encoding_rs::MACINTOSH,
        65001 => encoding_rs::UTF_8,
        _ => encoding_rs::WINDOWS_1252,
    }
}

#[inline]
fn read_u16_le(bytes: &[u8], offset: usize) -> u16 {
    u16::from_le_bytes([bytes[offset], bytes[offset + 1]])
}

#[inline]
fn read_u32_le(bytes: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes([bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]])
}
