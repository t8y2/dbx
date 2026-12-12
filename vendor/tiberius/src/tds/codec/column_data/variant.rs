use crate::{
    error::Error,
    sql_read_bytes::SqlReadBytes,
    tds::{Collation, Context, Numeric},
    ColumnData, FixedLenType, VarLenType,
};
use futures_util::io::{AsyncRead, Cursor};
use std::{
    io,
    pin::Pin,
    task::{Context as TaskContext, Poll},
};

pub(crate) async fn decode<R: SqlReadBytes + Unpin>(src: &mut R, max_len: usize) -> crate::Result<ColumnData<'static>> {
    let len = src.read_u32_le().await? as usize;
    if len == 0 {
        return Ok(ColumnData::Binary(None));
    }
    if len > max_len || len > 8016 {
        return Err(Error::Protocol("sql_variant exceeds its maximum length".into()));
    }
    let mut payload = vec![0; len];
    futures_util::io::AsyncReadExt::read_exact(src, &mut payload).await?;
    let [base, properties_len, rest @ ..] = payload.as_slice() else {
        return Err(Error::Protocol("sql_variant header is incomplete".into()));
    };
    let (properties, data) = rest
        .split_at_checked(*properties_len as usize)
        .ok_or_else(|| Error::Protocol("sql_variant properties are incomplete".into()))?;

    if let Ok(ty) = FixedLenType::try_from(*base) {
        if properties.is_empty() && ty != FixedLenType::Null {
            let mut reader = ValueReader::new(&[], data, src.context_mut());
            let value = super::fixed_len::decode(&mut reader, &ty).await?;
            return reader.finish(value);
        }
    }

    use VarLenType::*;
    let Ok(ty) = VarLenType::try_from(*base) else {
        return Ok(ColumnData::Binary(Some(payload.into())));
    };
    let value = match (ty, properties) {
        (BigBinary | BigVarBin, [_, _]) => ColumnData::Binary(Some(data.to_vec().into())),
        (BigChar | BigVarChar | NChar | NVarchar, [a, b, c, d, sort, _, _]) => {
            let collation = Collation::new(u32::from_le_bytes([*a, *b, *c, *d]), *sort);
            let mut reader = ValueReader::new(&(data.len() as u16).to_le_bytes(), data, src.context_mut());
            let value = super::string::decode(&mut reader, ty, data.len(), Some(collation)).await?;
            reader.finish(ColumnData::String(value))?
        }
        (Guid | Decimaln | Numericn, _) => {
            let mut reader = prefixed_value(data, src.context_mut())?;
            let value = match (ty, properties) {
                (Guid, []) if data.len() == 16 => super::guid::decode(&mut reader).await?,
                (Decimaln | Numericn, [_, scale]) if *scale <= Numeric::MAX_SCALE => {
                    ColumnData::Numeric(Numeric::decode(&mut reader, *scale).await?)
                }
                _ => return Ok(ColumnData::Binary(Some(payload.into()))),
            };
            reader.finish(value)?
        }
        #[cfg(feature = "tds73")]
        (Daten | Timen | Datetime2 | DatetimeOffsetn, _) => {
            let mut reader = prefixed_value(data, src.context_mut())?;
            let value = match (ty, properties) {
                (Daten, []) if data.len() == 3 => super::date::decode(&mut reader).await?,
                (Timen, [scale @ 0..=7]) => super::time::decode(&mut reader, usize::from(*scale)).await?,
                (Datetime2, [scale @ 0..=7]) => super::datetime2::decode(&mut reader, usize::from(*scale)).await?,
                (DatetimeOffsetn, [scale @ 0..=7]) => {
                    super::datetimeoffsetn::decode(&mut reader, usize::from(*scale)).await?
                }
                _ => return Ok(ColumnData::Binary(Some(payload.into()))),
            };
            reader.finish(value)?
        }
        _ => ColumnData::Binary(Some(payload.into())),
    };
    Ok(value)
}

fn prefixed_value<'a>(data: &[u8], context: &'a mut Context) -> crate::Result<ValueReader<'a>> {
    let len = u8::try_from(data.len()).map_err(|_| Error::Protocol("sql_variant base value is too long".into()))?;
    Ok(ValueReader::new(&[len], data, context))
}

// Reuse the ordinary value decoders within the variant's own wire boundary.
struct ValueReader<'a> {
    bytes: Cursor<Vec<u8>>,
    context: &'a mut Context,
}

impl<'a> ValueReader<'a> {
    fn new(prefix: &[u8], data: &[u8], context: &'a mut Context) -> Self {
        Self { bytes: Cursor::new([prefix, data].concat()), context }
    }

    fn finish(self, value: ColumnData<'static>) -> crate::Result<ColumnData<'static>> {
        if self.bytes.position() != self.bytes.get_ref().len() as u64 {
            return Err(Error::Protocol("sql_variant base value has trailing bytes".into()));
        }
        Ok(value)
    }
}

impl AsyncRead for ValueReader<'_> {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut TaskContext<'_>, buf: &mut [u8]) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.bytes).poll_read(cx, buf)
    }
}

impl SqlReadBytes for ValueReader<'_> {
    fn debug_buffer(&self) {}

    fn context(&self) -> &Context {
        self.context
    }

    fn context_mut(&mut self) -> &mut Context {
        self.context
    }
}
