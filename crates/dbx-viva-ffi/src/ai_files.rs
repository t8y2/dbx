//! Files that the user adds to a question for the assistant: aiAttachments.ts.

use std::fs::File;
use std::io::Read;
use std::path::Path;

use base64::Engine;
use encoding_rs::{DecoderResult, Encoding, GB18030, UTF_8, UTF_16BE, UTF_16LE};
use serde::{Deserialize, Serialize};

use crate::session::Session;

/// How much is read of a text, and how large a picture may be.
const TEXT: u64 = 48 << 10;
const PICTURE: u64 = 5 << 20;
const TEXTS: [&str; 12] = ["csv", "md", "markdown", "txt", "text", "json", "yaml", "yml", "xml", "log", "tsv", "sql"];

const UNREADABLE: &str = "Could not read the attachment.";

#[derive(Deserialize)]
pub(crate) struct AttachmentRequest {
    path: String,
    /// How its text is encoded, if the user said so.
    #[serde(default)]
    encoding: Option<TextEncoding>,
    /// How many UTF-16 units there is room for.
    room: usize,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum TextEncoding {
    Utf8,
    Gbk,
    Utf16Le,
    Utf16Be,
}

#[derive(Debug, Serialize)]
#[serde(untagged, rename_all_fields = "camelCase")]
pub(crate) enum Attachment {
    Text { name: String, content: String, truncated: bool, size_bytes: u64, effective_encoding: TextEncoding },
    Picture { name: String, media_type: &'static str, data: String, size_bytes: u64 },
}

impl TextEncoding {
    /// The encoding of a byte order mark and its length.
    fn marked(bytes: &[u8]) -> Option<(Self, usize)> {
        match bytes {
            [0xef, 0xbb, 0xbf, ..] => Some((Self::Utf8, 3)),
            [0xff, 0xfe, ..] => Some((Self::Utf16Le, 2)),
            [0xfe, 0xff, ..] => Some((Self::Utf16Be, 2)),
            _ => None,
        }
    }

    fn encoding(self) -> &'static Encoding {
        match self {
            Self::Utf8 => UTF_8,
            Self::Gbk => GB18030,
            Self::Utf16Le => UTF_16LE,
            Self::Utf16Be => UTF_16BE,
        }
    }

    /// The text, or None when the bytes are of another encoding. What is cut may end within
    /// a character.
    fn decode(self, bytes: &[u8], cut: bool) -> Option<String> {
        let start = Self::marked(bytes).filter(|(marked, _)| *marked == self).map_or(0, |(_, length)| length);
        let mut decoder = self.encoding().new_decoder_without_bom_handling();
        let bytes = &bytes[start..];
        let mut text = String::with_capacity(decoder.max_utf8_buffer_length_without_replacement(bytes.len())?);
        match decoder.decode_to_string_without_replacement(bytes, &mut text, !cut) {
            (DecoderResult::InputEmpty, _) => Some(text),
            _ => None,
        }
    }
}

fn read_text(bytes: &[u8], wanted: Option<TextEncoding>, cut: bool) -> Option<(String, TextEncoding)> {
    let encoding = wanted.or_else(|| TextEncoding::marked(bytes).map(|(encoding, _)| encoding));
    match encoding {
        Some(encoding) => encoding.decode(bytes, cut).map(|text| (text, encoding)),
        None => [TextEncoding::Utf8, TextEncoding::Gbk]
            .into_iter()
            .find_map(|encoding| encoding.decode(bytes, cut).map(|text| (text, encoding))),
    }
}

/// The start of a text, at most so many UTF-16 units long.
fn start(text: &str, room: usize) -> &str {
    let mut used = 0;
    let end = text.char_indices().find(|(_, char)| {
        used += char.len_utf16();
        used > room
    });
    &text[..end.map_or(text.len(), |(at, _)| at)]
}

fn attachment(request: &AttachmentRequest) -> Result<Attachment, String> {
    let path = Path::new(&request.path);
    let part = |part: Option<&std::ffi::OsStr>| part.unwrap_or_default().to_string_lossy().into_owned();
    let (name, extension) = (part(path.file_name()), part(path.extension()).to_lowercase());
    let media_type = match extension.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        _ => None,
    };
    if media_type.is_none() && !TEXTS.contains(&extension.as_str()) {
        return Err("This file type is not supported yet. Attach images or text-based files instead.".into());
    }
    let read = |most: u64| {
        let file = File::open(path)?;
        let size_bytes = file.metadata()?.len();
        let mut bytes = Vec::new();
        file.take(most).read_to_end(&mut bytes)?;
        Ok((bytes, size_bytes))
    };
    let (bytes, size_bytes) = read(if media_type.is_some() { PICTURE + 1 } else { TEXT })
        .map_err(|_: std::io::Error| UNREADABLE.to_string())?;
    if let Some(media_type) = media_type {
        if bytes.len() as u64 > PICTURE {
            return Err("Images must be 5 MB or smaller.".into());
        }
        let data = base64::engine::general_purpose::STANDARD.encode(bytes);
        return Ok(Attachment::Picture { name, media_type, data, size_bytes });
    }
    let cut = size_bytes > bytes.len() as u64;
    let Some((text, effective_encoding)) = read_text(&bytes, request.encoding, cut) else {
        let problem = match request.encoding {
            Some(_) => "Could not decode the attachment with that encoding.",
            None => UNREADABLE,
        };
        return Err(problem.into());
    };
    let content = start(&text, request.room);
    if content.trim().is_empty() {
        return Err("The CSV file is empty.".into());
    }
    let truncated = cut || content.len() < text.len();
    Ok(Attachment::Text { name, content: content.into(), truncated, size_bytes, effective_encoding })
}

impl Session {
    pub(crate) fn ai_attachment(&self, request: AttachmentRequest) -> Result<Attachment, String> {
        attachment(&request)
    }
}

#[cfg(test)]
mod tests {
    use super::{Attachment, AttachmentRequest, TextEncoding, attachment, read_text, start};

    #[test]
    fn a_text_is_read_in_its_encoding() {
        let read = |bytes: &[u8]| read_text(bytes, None, false).unwrap();
        assert_eq!(read("é".as_bytes()), ("é".into(), TextEncoding::Utf8));
        assert_eq!(read(b"\xd6\xd0\xce\xc4"), ("中文".into(), TextEncoding::Gbk));
        assert_eq!(read(b"\xff\xfea\0"), ("a".into(), TextEncoding::Utf16Le));
        assert_eq!(read(b"\xfe\xff\0a"), ("a".into(), TextEncoding::Utf16Be));
        assert_eq!(read(b"\xef\xbb\xbfa"), ("a".into(), TextEncoding::Utf8));
        assert_eq!(read_text(b"\xd6\xd0", Some(TextEncoding::Utf8), false), None);
        assert_eq!(
            read_text("aé".as_bytes().split_last().unwrap().1, None, true),
            Some(("a".into(), TextEncoding::Utf8))
        );
    }

    #[test]
    fn a_text_is_cut_between_characters() {
        assert_eq!(start("a😀b", 2), "a");
        assert_eq!(start("a😀b", 3), "a😀");
        assert_eq!(start("ab", 2), "ab");
    }

    #[test]
    fn files_are_texts_or_pictures() {
        let directory = std::env::temp_dir().join(format!("dbx-attachments-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&directory).unwrap();
        let add = |name: &str, bytes: &[u8]| {
            let path = directory.join(name);
            std::fs::write(&path, bytes).unwrap();
            attachment(&AttachmentRequest { path: path.to_string_lossy().into(), encoding: None, room: 12_000 })
        };
        let Attachment::Text { name, content, truncated, size_bytes, .. } = add("A.CSV", &[b'x'; 60_000]).unwrap()
        else {
            panic!("no text")
        };
        assert_eq!((name.as_str(), content.len(), truncated, size_bytes), ("A.CSV", 12_000, true, 60_000));
        let Attachment::Picture { media_type, data, .. } = add("b.png", b"png").unwrap() else { panic!("no picture") };
        assert_eq!((media_type, data.as_str()), ("image/png", "cG5n"));
        assert!(add("c.pdf", b"pdf").unwrap_err().contains("not supported"));
        assert!(add("d.txt", b" \n").unwrap_err().contains("empty"));
        assert!(add("e.gif", &vec![0; (5 << 20) + 1]).unwrap_err().contains("5 MB"));
        std::fs::remove_dir_all(directory).unwrap();
    }
}
