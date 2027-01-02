use crate::{error::Error, sql_read_bytes::SqlReadBytes, tds::Numeric, ColumnData};

/// `money` and `smallmoney` are integers of ten-thousandths. An `f64` has 53 bits for them, which rounds large
/// amounts, so they are returned as the decimals they are.
pub(crate) async fn decode<R>(src: &mut R, len: u8) -> crate::Result<ColumnData<'static>>
where
    R: SqlReadBytes + Unpin,
{
    let value = match len {
        0 => None,
        4 => Some(i64::from(src.read_i32_le().await?)),
        8 => {
            let high = i64::from(src.read_i32_le().await?);
            let low = i64::from(src.read_u32_le().await?);

            Some((high << 32) | low)
        }
        _ => {
            return Err(Error::Protocol(
                format!("money: length of {} is invalid", len).into(),
            ))
        }
    };

    Ok(ColumnData::Numeric(value.map(|value| {
        Numeric::new_with_scale(value.into(), 4)
    })))
}
