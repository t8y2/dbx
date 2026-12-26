use super::{
    budgeted_page_len, collection_overflow_sessions, hash_item_page_bytes, parse_hash_pairs, redis_value_to_bytes,
    take_vec_page, ConnectionLike, Instant, RedisCollectionOverflowItems, RedisCollectionOverflowKind,
    RedisCollectionOverflowSession, RedisHashItem, RedisOperationScope, RedisRawValue, COLLECTION_PAGE_SIZE,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum TairHash {
    Cloud,
    Module,
}

impl TairHash {
    pub(super) fn from_type(name: &str) -> Option<Self> {
        if name.eq_ignore_ascii_case("exhash---") {
            Some(Self::Cloud)
        } else if name.eq_ignore_ascii_case("tairhash-") {
            Some(Self::Module)
        } else {
            None
        }
    }

    pub(super) async fn page<C: ConnectionLike + Send + Sync + Unpin>(
        self,
        con: &mut C,
        scope: Option<&RedisOperationScope>,
        key: &[u8],
        cursor: u64,
        count: usize,
        filter: Option<&str>,
    ) -> Result<(Option<u64>, Vec<RedisHashItem>), String> {
        // Database-wide value searches only consume the preview. Reserving a session
        // for every matching key would evict active viewers from the bounded pool.
        let Some(scope) = scope else {
            let (_, mut items) = self.scan(con, key, &[], count, filter).await?;
            items.truncate(budgeted_page_len(&items, count, hash_item_page_bytes));
            return Ok((None, items));
        };
        // Cloud cursors are arbitrary field bytes. Only expose the scoped session ID over IPC.
        let kind = RedisCollectionOverflowKind::TairHash(self);
        let mut session = if cursor == 0 {
            RedisCollectionOverflowSession {
                scope: scope.clone(),
                key: key.to_vec(),
                kind,
                filter: filter.map(str::to_owned),
                sort_direction: None,
                followup_cursor: 0,
                items: RedisCollectionOverflowItems::TairHash { next: Vec::new(), items: Vec::new() },
                last_used: Instant::now(),
            }
        } else {
            collection_overflow_sessions()
                .lock()
                .await
                .take_matching(cursor, scope, key, kind, filter, None)
                .ok_or("Invalid or expired TairHash cursor")?
        };
        let RedisCollectionOverflowItems::TairHash { next, items } = &mut session.items else {
            return Err("Invalid TairHash session".into());
        };
        if items.is_empty() {
            match self.scan(con, key, next, count.max(1), filter).await {
                Ok(page) => (*next, *items) = page,
                Err(error) => {
                    if cursor != 0 {
                        collection_overflow_sessions().lock().await.reinsert(cursor, session);
                    }
                    return Err(error);
                }
            }
        }
        let len = budgeted_page_len(items, count, hash_item_page_bytes);
        let page = take_vec_page(items, len);
        let cursor = if next.is_empty() && items.is_empty() {
            None
        } else {
            Some(collection_overflow_sessions().lock().await.insert(session))
        };
        Ok((cursor, page))
    }

    async fn scan<C: ConnectionLike + Send + Sync + Unpin>(
        self,
        con: &mut C,
        key: &[u8],
        cursor: &[u8],
        count: usize,
        filter: Option<&str>,
    ) -> Result<(Vec<u8>, Vec<RedisHashItem>), String> {
        let mut cmd = redis::cmd("EXHSCAN");
        cmd.arg(key);
        // Alibaba Cloud returns the first field of the next page (inclusive).
        // The open-source module uses Redis-style numeric SCAN cursors.
        match self {
            Self::Cloud if cursor.is_empty() => cmd.arg("^").arg("xx"),
            Self::Cloud => cmd.arg(">=").arg(cursor),
            Self::Module => cmd.arg(if cursor.is_empty() { b"0" } else { cursor }),
        };
        let lowered = filter.map(str::to_lowercase);
        let raw: RedisRawValue = match cmd.arg("COUNT").arg(count).query_async(con).await {
            Ok(raw) => raw,
            // Persistent-memory instances lack EXHSCAN. Limit EXHGETALL to a single preview page.
            Err(error) if self == Self::Cloud && cursor.is_empty() && scan_unsupported(&error) => {
                let len: u64 = redis::cmd("EXHLEN").arg(key).query_async(con).await.map_err(|e| e.to_string())?;
                if len > COLLECTION_PAGE_SIZE as u64 {
                    return Err(error.to_string());
                }
                let entries = redis::cmd("EXHGETALL").arg(key).query_async(con).await.map_err(|e| e.to_string())?;
                return Ok((Vec::new(), parse_hash_pairs(entries, lowered.as_deref())?));
            }
            Err(error) => return Err(error.to_string()),
        };
        let RedisRawValue::Array(mut parts) = raw else {
            return Err("Invalid EXHSCAN response".into());
        };
        if parts.is_empty() {
            return Ok((Vec::new(), Vec::new()));
        }
        if parts.len() != 2 {
            return Err("Invalid EXHSCAN response".into());
        }
        let entries = parts.pop().unwrap();
        let mut next = redis_value_to_bytes(parts.pop().unwrap()).ok_or("Invalid EXHSCAN cursor")?;
        if self == Self::Module && next == b"0" {
            next.clear();
        }
        if !next.is_empty() && next == cursor {
            return Err("EXHSCAN cursor did not advance".into());
        }
        let items = parse_hash_pairs(entries, lowered.as_deref())?;
        Ok((next, items))
    }
}

fn scan_unsupported(error: &redis::RedisError) -> bool {
    if error.kind() != redis::ErrorKind::Server(redis::ServerErrorKind::ResponseError) {
        return false;
    }
    let detail = error.detail().unwrap_or_default().to_ascii_lowercase();
    detail.starts_with("unknown command") || detail.contains("not support") || detail.contains("unsupported command")
}
