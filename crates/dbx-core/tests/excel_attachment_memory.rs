//! Standalone bounded-memory integration tests for Excel attachment parsing.
//!
//! Installs a zero-dependency `#[global_allocator]` wrapping `std::alloc::System`
//! so every heap allocation — including `calamine`, `zip`, `flate2`, `quick_xml`,
//! and our own parsers — is accounted for.

use std::alloc::{GlobalAlloc, Layout, System};
use std::io::{Cursor, Write};
use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicUsize, Ordering};
use std::sync::Mutex;

use dbx_core::excel_attachment::{parse_ai_excel_attachment_bytes, AiExcelAttachmentError};

struct TrackingAllocator;

static TRACKING_ACTIVE: AtomicBool = AtomicBool::new(false);
static LIVE_BYTES: AtomicIsize = AtomicIsize::new(0);
static PEAK_LIVE_BYTES: AtomicUsize = AtomicUsize::new(0);
static TOTAL_ALLOCATED_BYTES: AtomicUsize = AtomicUsize::new(0);
static PEAK_SINGLE_ALLOC_BYTES: AtomicUsize = AtomicUsize::new(0);

#[inline]
fn record_alloc(size: usize) {
    if !TRACKING_ACTIVE.load(Ordering::Relaxed) {
        return;
    }
    TOTAL_ALLOCATED_BYTES.fetch_add(size, Ordering::Relaxed);
    PEAK_SINGLE_ALLOC_BYTES.fetch_max(size, Ordering::Relaxed);
    let live = LIVE_BYTES.fetch_add(size as isize, Ordering::Relaxed) + size as isize;
    if live > 0 {
        PEAK_LIVE_BYTES.fetch_max(live as usize, Ordering::Relaxed);
    }
}

#[inline]
fn record_dealloc(size: usize) {
    if !TRACKING_ACTIVE.load(Ordering::Relaxed) {
        return;
    }
    LIVE_BYTES.fetch_sub(size as isize, Ordering::Relaxed);
}

unsafe impl GlobalAlloc for TrackingAllocator {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let ptr = unsafe { System.alloc(layout) };
        if !ptr.is_null() {
            record_alloc(layout.size());
        }
        ptr
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        record_dealloc(layout.size());
        unsafe { System.dealloc(ptr, layout) };
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        let ptr = unsafe { System.alloc_zeroed(layout) };
        if !ptr.is_null() {
            record_alloc(layout.size());
        }
        ptr
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        let new_ptr = unsafe { System.realloc(ptr, layout, new_size) };
        if !new_ptr.is_null() && TRACKING_ACTIVE.load(Ordering::Relaxed) {
            let old_size = layout.size();
            let delta = new_size as isize - old_size as isize;
            let live = LIVE_BYTES.fetch_add(delta, Ordering::Relaxed) + delta;
            if live > 0 {
                PEAK_LIVE_BYTES.fetch_max(live as usize, Ordering::Relaxed);
            }
            if new_size > old_size {
                TOTAL_ALLOCATED_BYTES.fetch_add(new_size - old_size, Ordering::Relaxed);
                PEAK_SINGLE_ALLOC_BYTES.fetch_max(new_size, Ordering::Relaxed);
            }
        }
        new_ptr
    }
}

#[global_allocator]
static ALLOCATOR: TrackingAllocator = TrackingAllocator;

static TEST_SERIALIZER: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Copy)]
struct AllocStats {
    peak_live: usize,
    total_allocated: usize,
    peak_single_alloc: usize,
}

struct ActiveGuard;

impl Drop for ActiveGuard {
    fn drop(&mut self) {
        TRACKING_ACTIVE.store(false, Ordering::SeqCst);
    }
}

fn measure_allocations<T>(f: impl FnOnce() -> T) -> (T, AllocStats) {
    let _serial = TEST_SERIALIZER.lock().unwrap_or_else(|e| e.into_inner());
    LIVE_BYTES.store(0, Ordering::SeqCst);
    PEAK_LIVE_BYTES.store(0, Ordering::SeqCst);
    TOTAL_ALLOCATED_BYTES.store(0, Ordering::SeqCst);
    PEAK_SINGLE_ALLOC_BYTES.store(0, Ordering::SeqCst);
    TRACKING_ACTIVE.store(true, Ordering::SeqCst);
    let guard = ActiveGuard;
    let output = f();
    drop(guard);
    let stats = AllocStats {
        peak_live: PEAK_LIVE_BYTES.load(Ordering::SeqCst),
        total_allocated: TOTAL_ALLOCATED_BYTES.load(Ordering::SeqCst),
        peak_single_alloc: PEAK_SINGLE_ALLOC_BYTES.load(Ordering::SeqCst),
    };
    (output, stats)
}

// ---------------------------------------------------------------------------
// Synthetic `.xls` (OLE2/CFB v3 + BIFF8) and `.xlsx` (ZIP) fixture builders
// ---------------------------------------------------------------------------

const OLE_MAGIC: &[u8] = &[0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1];

fn wrap_workbook_in_cfb(workbook_stream: &[u8]) -> Vec<u8> {
    const SECTOR: usize = 512;
    const FREESECT: u32 = 0xFFFF_FFFF;
    const ENDOFCHAIN: u32 = 0xFFFF_FFFE;
    const FATSECT: u32 = 0xFFFF_FFFD;

    // Pad stream to >= 4096 B so it always uses the regular FAT (no MiniStream).
    let stream_len = workbook_stream.len().max(4096);
    let data_sectors = stream_len.div_ceil(SECTOR);
    // Reserve sector 0 = Dir, then FAT sectors, then data sectors.
    // Solve num_fat_sectors iteratively (128 FAT entries per 512B sector).
    let mut num_fat_sectors = 1usize;
    loop {
        let total_sectors = 1 + num_fat_sectors + data_sectors;
        let needed_fat = total_sectors.div_ceil(128);
        if needed_fat == num_fat_sectors {
            break;
        }
        num_fat_sectors = needed_fat;
    }
    assert!(num_fat_sectors <= 109, "fixture fits in header DIFAT");

    let total_sectors = 1 + num_fat_sectors + data_sectors;
    let first_fat_sector = 1u32;
    let first_data_sector = (1 + num_fat_sectors) as u32;

    let mut header = vec![0u8; SECTOR];
    header[0..8].copy_from_slice(OLE_MAGIC);
    header[24..26].copy_from_slice(&0x003Eu16.to_le_bytes());
    header[26..28].copy_from_slice(&0x0003u16.to_le_bytes());
    header[28..30].copy_from_slice(&0xFFFEu16.to_le_bytes());
    header[30..32].copy_from_slice(&9u16.to_le_bytes());
    header[32..34].copy_from_slice(&6u16.to_le_bytes());
    header[44..48].copy_from_slice(&(num_fat_sectors as u32).to_le_bytes());
    header[48..52].copy_from_slice(&0u32.to_le_bytes()); // dir at sector 0
    header[56..60].copy_from_slice(&4096u32.to_le_bytes());
    header[60..64].copy_from_slice(&ENDOFCHAIN.to_le_bytes());
    header[64..68].copy_from_slice(&0u32.to_le_bytes());
    header[68..72].copy_from_slice(&ENDOFCHAIN.to_le_bytes());
    header[72..76].copy_from_slice(&0u32.to_le_bytes());
    for i in 0..109 {
        let sid = if i < num_fat_sectors { first_fat_sector + i as u32 } else { FREESECT };
        header[76 + i * 4..76 + (i + 1) * 4].copy_from_slice(&sid.to_le_bytes());
    }

    let mut fat = vec![FREESECT; num_fat_sectors * 128];
    fat[0] = ENDOFCHAIN; // directory sector
    for i in 0..num_fat_sectors {
        fat[first_fat_sector as usize + i] = FATSECT;
    }
    for i in 0..data_sectors {
        let sid = first_data_sector as usize + i;
        fat[sid] = if i + 1 < data_sectors { (sid + 1) as u32 } else { ENDOFCHAIN };
    }

    let mut dir = [0u8; SECTOR];
    let write_dir = |dir: &mut [u8], slot: usize, name: &str, obj_type: u8, start: u32, size: u32| {
        let e = &mut dir[slot * 128..(slot + 1) * 128];
        let u16s: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
        for (i, u) in u16s.iter().enumerate() {
            e[i * 2..i * 2 + 2].copy_from_slice(&u.to_le_bytes());
        }
        e[64..66].copy_from_slice(&((u16s.len() * 2) as u16).to_le_bytes());
        e[66] = obj_type;
        e[67] = 1;
        e[68..72].copy_from_slice(&0xFFFF_FFFFu32.to_le_bytes());
        e[72..76].copy_from_slice(&0xFFFF_FFFFu32.to_le_bytes());
        e[76..80].copy_from_slice(&0xFFFF_FFFFu32.to_le_bytes());
        e[116..120].copy_from_slice(&start.to_le_bytes());
        e[120..124].copy_from_slice(&size.to_le_bytes());
    };
    write_dir(&mut dir, 0, "Root Entry", 5, ENDOFCHAIN, 0);
    dir[76..80].copy_from_slice(&1u32.to_le_bytes());
    write_dir(&mut dir, 1, "Workbook", 2, first_data_sector, stream_len as u32);

    let mut out = Vec::with_capacity((total_sectors + 1) * SECTOR);
    out.extend_from_slice(&header);
    out.extend_from_slice(&dir);
    for f in 0..num_fat_sectors {
        let mut sec = [0u8; SECTOR];
        for i in 0..128 {
            sec[i * 4..(i + 1) * 4].copy_from_slice(&fat[f * 128 + i].to_le_bytes());
        }
        out.extend_from_slice(&sec);
    }
    for s in 0..data_sectors {
        let mut sec = [0u8; SECTOR];
        let off = s * SECTOR;
        if off < workbook_stream.len() {
            let take = (workbook_stream.len() - off).min(SECTOR);
            sec[..take].copy_from_slice(&workbook_stream[off..off + take]);
        }
        out.extend_from_slice(&sec);
    }
    out
}

fn push_biff(buf: &mut Vec<u8>, typ: u16, payload: &[u8]) {
    buf.extend_from_slice(&typ.to_le_bytes());
    buf.extend_from_slice(&(payload.len() as u16).to_le_bytes());
    buf.extend_from_slice(payload);
}

fn biff8_bof(dt: u16) -> [u8; 16] {
    let mut p = [0u8; 16];
    p[0..2].copy_from_slice(&0x0600u16.to_le_bytes());
    p[2..4].copy_from_slice(&dt.to_le_bytes());
    p
}

fn biff8_label(row: u16, col: u16, text: &str) -> Vec<u8> {
    let mut p = Vec::with_capacity(9 + text.len());
    p.extend_from_slice(&row.to_le_bytes());
    p.extend_from_slice(&col.to_le_bytes());
    p.extend_from_slice(&0u16.to_le_bytes());
    p.extend_from_slice(&(text.len() as u16).to_le_bytes());
    p.push(0); // compressed Latin-1
    p.extend_from_slice(text.as_bytes());
    p
}

fn biff8_labelsst(row: u16, col: u16, isst: u32) -> [u8; 10] {
    let mut p = [0u8; 10];
    p[0..2].copy_from_slice(&row.to_le_bytes());
    p[2..4].copy_from_slice(&col.to_le_bytes());
    p[6..10].copy_from_slice(&isst.to_le_bytes());
    p
}

fn build_single_sheet_biff(sheet_name: &str, sst_records: &[(u16, Vec<u8>)], sheet_body: &[u8]) -> Vec<u8> {
    let mut globals = Vec::new();
    push_biff(&mut globals, 0x0809, &biff8_bof(0x0005));
    for (typ, payload) in sst_records {
        push_biff(&mut globals, *typ, payload);
    }
    let bs_offset_pos = globals.len() + 4;
    let mut bs = Vec::new();
    bs.extend_from_slice(&0u32.to_le_bytes());
    bs.push(0); // visible
    bs.push(0); // worksheet
    bs.push(sheet_name.len() as u8);
    bs.push(0);
    bs.extend_from_slice(sheet_name.as_bytes());
    push_biff(&mut globals, 0x0085, &bs);
    push_biff(&mut globals, 0x000A, &[]);

    let sheet_offset = globals.len() as u32;
    globals[bs_offset_pos..bs_offset_pos + 4].copy_from_slice(&sheet_offset.to_le_bytes());
    globals.extend_from_slice(sheet_body);
    globals
}

fn build_deflated_xlsx(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let mut cursor = Cursor::new(Vec::new());
    {
        let mut zip = zip::ZipWriter::new(&mut cursor);
        let options = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
        for (name, data) in entries {
            zip.start_file(*name, options).unwrap();
            zip.write_all(data).unwrap();
        }
        zip.finish().unwrap();
    }
    cursor.into_inner()
}

/// Overwrite the 32-bit `uncompressed_size` field in both the Local File Header
/// (`PK\x03\x04` + 22) and Central Directory Header (`PK\x01\x02` + 24) for
/// entries matching `target_name`, simulating a forged ZIP-bomb header.
fn forge_zip_uncompressed_size(zip_bytes: &mut [u8], target_name: &str, forged_size: u32) -> (usize, usize) {
    let target = target_name.as_bytes();
    let mut lfh_patched = 0usize;
    let mut cdh_patched = 0usize;

    let mut i = 0usize;
    while i + 30 <= zip_bytes.len() {
        if &zip_bytes[i..i + 4] == b"PK\x03\x04" {
            let name_len = u16::from_le_bytes([zip_bytes[i + 26], zip_bytes[i + 27]]) as usize;
            if i + 30 + name_len <= zip_bytes.len() && &zip_bytes[i + 30..i + 30 + name_len] == target {
                zip_bytes[i + 22..i + 26].copy_from_slice(&forged_size.to_le_bytes());
                lfh_patched += 1;
            }
        } else if i + 46 <= zip_bytes.len() && &zip_bytes[i..i + 4] == b"PK\x01\x02" {
            let name_len = u16::from_le_bytes([zip_bytes[i + 28], zip_bytes[i + 29]]) as usize;
            if i + 46 + name_len <= zip_bytes.len() && &zip_bytes[i + 46..i + 46 + name_len] == target {
                zip_bytes[i + 24..i + 28].copy_from_slice(&forged_size.to_le_bytes());
                cdh_patched += 1;
            }
        }
        i += 1;
    }
    (lfh_patched, cdh_patched)
}

// ---------------------------------------------------------------------------
// Bounded-memory regression tests
// ---------------------------------------------------------------------------

#[test]
fn sparse_valid_bounds_xls_stays_bounded() {
    let mut sheet = Vec::new();
    push_biff(&mut sheet, 0x0809, &biff8_bof(0x0010));
    push_biff(&mut sheet, 0x0204, &biff8_label(0, 0, "safe"));
    push_biff(&mut sheet, 0x0204, &biff8_label(65_535, 255, "far"));
    push_biff(&mut sheet, 0x000A, &[]);

    let biff = build_single_sheet_biff("SparseValid", &[], &sheet);
    let xls = wrap_workbook_in_cfb(&biff);

    let (result, stats) = measure_allocations(|| parse_ai_excel_attachment_bytes("sparse-valid.xls", &xls, 12_000));
    let parsed = result.expect("sparse valid .xls should parse safely");
    assert!(parsed.truncated);
    assert!(parsed.content.contains("safe"));
    assert!(!parsed.content.contains("far"));
    assert!(stats.peak_live < 4 * 1024 * 1024, "sparse valid .xls peak_live exceeded 4 MiB: {stats:?}");
    assert!(stats.total_allocated < 8 * 1024 * 1024, "sparse valid .xls total_allocated exceeded 8 MiB: {stats:?}");
    assert!(stats.peak_single_alloc < 2 * 1024 * 1024, "sparse valid .xls peak_single_alloc exceeded 2 MiB: {stats:?}");
}

#[test]
fn sparse_forged_dimensions_xls_stays_bounded() {
    // Forged BIFF8 Dimensions claiming 65,536 rows x 65,535 cols plus a cell at
    // (65535, 65535) — naive `calamine::Xls` allocates ~137 GiB and OOMs.
    let mut sheet = Vec::new();
    push_biff(&mut sheet, 0x0809, &biff8_bof(0x0010));
    let mut dims = [0u8; 14];
    dims[0..4].copy_from_slice(&0u32.to_le_bytes());
    dims[4..8].copy_from_slice(&65_536u32.to_le_bytes());
    dims[8..10].copy_from_slice(&0u16.to_le_bytes());
    dims[10..12].copy_from_slice(&65_535u16.to_le_bytes());
    push_biff(&mut sheet, 0x0200, &dims);
    push_biff(&mut sheet, 0x0204, &biff8_label(0, 0, "safe"));
    push_biff(&mut sheet, 0x0204, &biff8_label(65_535, 65_535, "forged_far"));
    push_biff(&mut sheet, 0x000A, &[]);

    let biff = build_single_sheet_biff("SparseForged", &[], &sheet);
    let xls = wrap_workbook_in_cfb(&biff);

    let (result, stats) = measure_allocations(|| parse_ai_excel_attachment_bytes("sparse-forged.xls", &xls, 12_000));
    let parsed = result.expect("sparse forged .xls should parse safely");
    assert!(parsed.truncated);
    assert!(parsed.content.contains("safe"));
    assert!(!parsed.content.contains("forged_far"));
    assert!(stats.peak_live < 4 * 1024 * 1024, "sparse forged .xls peak_live exceeded 4 MiB: {stats:?}");
    assert!(stats.total_allocated < 8 * 1024 * 1024, "sparse forged .xls total_allocated exceeded 8 MiB: {stats:?}");
}

#[test]
fn repeated_long_shared_strings_xlsx_stays_bounded() {
    // One 32 KiB shared string referenced 20,000 times (2,000 rows x 10 cols).
    // Naive post-sheet truncation would clone ~640 MiB before truncating.
    let shared_payload = "A".repeat(32_768);
    let shared_strings_xml = format!(
        r#"<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="20000" uniqueCount="1"><si><t>{shared_payload}</t></si></sst>"#
    );
    let mut sheet_xml = String::from(
        r#"<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>"#,
    );
    let cols = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J"];
    for row in 1..=2_000 {
        sheet_xml.push_str(&format!(r#"<row r="{row}">"#));
        for col in cols {
            sheet_xml.push_str(&format!(r#"<c r="{col}{row}" t="s"><v>0</v></c>"#));
        }
        sheet_xml.push_str("</row>");
    }
    sheet_xml.push_str("</sheetData></worksheet>");

    let xlsx = build_deflated_xlsx(&[
        (
            "[Content_Types].xml",
            br#"<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/></Types>"#,
        ),
        (
            "_rels/.rels",
            br#"<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>"#,
        ),
        (
            "xl/workbook.xml",
            br#"<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Repeated" sheetId="1" r:id="rId1"/></sheets></workbook>"#,
        ),
        (
            "xl/_rels/workbook.xml.rels",
            br#"<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>"#,
        ),
        ("xl/sharedStrings.xml", shared_strings_xml.as_bytes()),
        ("xl/worksheets/sheet1.xml", sheet_xml.as_bytes()),
    ]);

    let (result, stats) = measure_allocations(|| parse_ai_excel_attachment_bytes("repeated.xlsx", &xlsx, 4_000));
    let parsed = result.expect("repeated shared-string .xlsx should parse safely");
    assert!(parsed.truncated);
    assert!(parsed.content.encode_utf16().count() <= 4_000);
    assert!(parsed.content.contains("AAAA"));
    assert!(stats.peak_live < 8 * 1024 * 1024, "repeated shared-string .xlsx peak_live exceeded 8 MiB: {stats:?}");
    assert!(
        stats.total_allocated < 16 * 1024 * 1024,
        "repeated shared-string .xlsx total_allocated exceeded 16 MiB: {stats:?}"
    );
}

#[test]
fn repeated_long_sst_xls_stays_bounded() {
    // One 32 KiB SST string split across 4 Continue records, referenced by
    // 20,000 LabelSst cells (2,000 rows x 10 cols).
    let mut sst_records: Vec<(u16, Vec<u8>)> = Vec::new();
    let mut sst_first = Vec::new();
    sst_first.extend_from_slice(&20_000u32.to_le_bytes()); // total refs
    sst_first.extend_from_slice(&1u32.to_le_bytes()); // unique count
    sst_first.extend_from_slice(&32_000u16.to_le_bytes()); // char count
    sst_first.push(0); // compressed Latin-1
    sst_first.extend(std::iter::repeat_n(b'B', 8_000));
    sst_records.push((0x00FC, sst_first));
    for _ in 0..3 {
        let mut cont = Vec::with_capacity(8_001);
        cont.push(0); // fHighByte = 0
        cont.extend(std::iter::repeat_n(b'B', 8_000));
        sst_records.push((0x003C, cont));
    }

    let mut sheet = Vec::new();
    push_biff(&mut sheet, 0x0809, &biff8_bof(0x0010));
    for row in 0..2_000u16 {
        for col in 0..10u16 {
            push_biff(&mut sheet, 0x00FD, &biff8_labelsst(row, col, 0));
        }
    }
    push_biff(&mut sheet, 0x000A, &[]);

    let biff = build_single_sheet_biff("RepeatedXls", &sst_records, &sheet);
    let xls = wrap_workbook_in_cfb(&biff);

    let (result, stats) = measure_allocations(|| parse_ai_excel_attachment_bytes("repeated.xls", &xls, 4_000));
    let parsed = result.expect("repeated SST .xls should parse safely");
    assert!(parsed.truncated);
    assert!(parsed.content.encode_utf16().count() <= 4_000);
    assert!(parsed.content.contains("BBBB"));
    assert!(stats.peak_live < 8 * 1024 * 1024, "repeated SST .xls peak_live exceeded 8 MiB: {stats:?}");
    assert!(stats.total_allocated < 16 * 1024 * 1024, "repeated SST .xls total_allocated exceeded 16 MiB: {stats:?}");
}

#[test]
fn forged_header_zip_bomb_xlsx_is_rejected_with_bounded_memory() {
    // Case A: Single critical XML (`xl/sharedStrings.xml`) inflates to 33 MiB
    // while both LFH and CDH claim `uncompressed_size = 100`.
    let critical_bomb = vec![b' '; 33 * 1024 * 1024];
    let mut xlsx_critical =
        build_deflated_xlsx(&[("[Content_Types].xml", b"<Types/>"), ("xl/sharedStrings.xml", &critical_bomb)]);
    drop(critical_bomb);
    let (lfh, cdh) = forge_zip_uncompressed_size(&mut xlsx_critical, "xl/sharedStrings.xml", 100);
    assert_eq!((lfh, cdh), (1, 1), "must patch both LFH and CDH uncompressed_size");

    let (result_a, stats_a) =
        measure_allocations(|| parse_ai_excel_attachment_bytes("bomb-xml.xlsx", &xlsx_critical, 12_000));
    assert!(
        matches!(result_a, Err(AiExcelAttachmentError::ParseFailed(_))),
        "expected ParseFailed for forged critical XML bomb, got: {result_a:?}"
    );
    assert!(stats_a.peak_live < 4 * 1024 * 1024, "forged critical XML bomb peak_live exceeded 4 MiB: {stats_a:?}");
    assert!(
        stats_a.total_allocated < 8 * 1024 * 1024,
        "forged critical XML bomb total_allocated exceeded 8 MiB: {stats_a:?}"
    );

    // Case B: Five non-critical entries each inflate to 28 MiB (140 MiB total > 128 MiB cap)
    // while every entry's LFH and CDH claim `uncompressed_size = 100`.
    let chunk_28m = vec![b'0'; 28 * 1024 * 1024];
    let mut xlsx_total = build_deflated_xlsx(&[
        ("xl/worksheets/sheet1.xml", &chunk_28m),
        ("xl/worksheets/sheet2.xml", &chunk_28m),
        ("xl/worksheets/sheet3.xml", &chunk_28m),
        ("xl/worksheets/sheet4.xml", &chunk_28m),
        ("xl/worksheets/sheet5.xml", &chunk_28m),
    ]);
    drop(chunk_28m);
    for i in 1..=5 {
        let name = format!("xl/worksheets/sheet{i}.xml");
        let patched = forge_zip_uncompressed_size(&mut xlsx_total, &name, 100);
        assert_eq!(patched, (1, 1), "must patch both headers for {name}");
    }

    let (result_b, stats_b) =
        measure_allocations(|| parse_ai_excel_attachment_bytes("bomb-total.xlsx", &xlsx_total, 12_000));
    assert!(
        matches!(result_b, Err(AiExcelAttachmentError::ParseFailed(_))),
        "expected ParseFailed for forged total-size bomb, got: {result_b:?}"
    );
    assert!(stats_b.peak_live < 4 * 1024 * 1024, "forged total-size bomb peak_live exceeded 4 MiB: {stats_b:?}");
    assert!(
        stats_b.total_allocated < 8 * 1024 * 1024,
        "forged total-size bomb total_allocated exceeded 8 MiB: {stats_b:?}"
    );
}
