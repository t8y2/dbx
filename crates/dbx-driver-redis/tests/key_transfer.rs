use dbx_driver_redis::{select_db, transfer_keys, RedisTransfer as Action, RedisTransferResult as Result};
use std::time::{SystemTime, UNIX_EPOCH};

#[test]
fn validates_scope_and_mutation_policy() {
    let copy = Action::Copy { target: 3, replace: false };
    assert!(copy.validate(3, 1).is_err());
    assert!(copy.validate(0, 0).is_err());
    assert!(copy.validate(0, 129).is_err());
    assert!(copy.validate(0, 64).is_ok());
    assert!(Action::Dump.validate(0, 2).is_err());
    assert_eq!(Action::Dump.write_command(), None);
    assert_eq!(copy.write_command(), Some("COPY"));
    assert_eq!(Action::Move { target: 2 }.write_command(), Some("MOVE"));
    let restore = Action::Restore { payload: String::new(), ttl_ms: -1, replace: false };
    assert_eq!(restore.write_command(), Some("RESTORE"));
    assert!(serde_json::from_str::<Action>(r#"{"kind":"move","target":1,"replace":true}"#).is_err());
}

// Use an isolated server with logical DBs 0 and 3. Runs against pre-6.2 and modern Redis.
#[tokio::test]
#[ignore = "requires DBX_TRANSFER_REDIS_URL"]
async fn live_transfer_binary_keys_expiry_and_conflicts() {
    let client = redis::Client::open(std::env::var("DBX_TRANSFER_REDIS_URL").unwrap()).unwrap();
    let mut con = client.get_multiplexed_async_connection().await.unwrap();
    let prefix = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let mut key = format!("dbx-test:{prefix}").into_bytes();
    key.extend([255, 0]);
    let value = [0, 1, 254, 255];
    let keys = vec![key.clone(), format!("missing:{prefix}").into_bytes()];
    select_db(&mut con, 0).await.unwrap();
    redis::cmd("SET").arg(&key).arg(&value[..]).arg("PX").arg(60000).query_async::<()>(&mut con).await.unwrap();
    let copy = Action::Copy { target: 3, replace: false };
    let moved = Action::Move { target: 3 };
    let results = transfer_keys(&mut con, 0, &keys, &copy, true).await.unwrap();
    assert_eq!(results, [Result::Applied, Result::Skipped]);
    let one = &keys[..1];
    let dumped = transfer_keys(&mut con, 0, one, &Action::Dump, true).await.unwrap();
    let Result::Dumped { payload, ttl_ms } = &dumped[0] else { panic!() };
    assert!((1..=60000).contains(ttl_ms));
    assert_eq!(transfer_keys(&mut con, 0, one, &copy, true).await.unwrap(), [Result::Skipped]);
    assert_eq!(transfer_keys(&mut con, 0, one, &moved, true).await.unwrap(), [Result::Skipped]);
    let replace = Action::Copy { target: 3, replace: true };
    assert_eq!(transfer_keys(&mut con, 0, one, &replace, true).await.unwrap(), [Result::Applied]);
    select_db(&mut con, 3).await.unwrap();
    assert_eq!(redis::cmd("GET").arg(&key).query_async::<Vec<u8>>(&mut con).await.unwrap(), value);
    assert!(redis::cmd("PTTL").arg(&key).query_async::<i64>(&mut con).await.unwrap() > 0);
    let restore = |replace| Action::Restore { payload: payload.clone(), ttl_ms: *ttl_ms, replace };
    assert_eq!(transfer_keys(&mut con, 3, one, &restore(false), true).await.unwrap(), [Result::Skipped]);
    assert_eq!(transfer_keys(&mut con, 3, one, &restore(true), true).await.unwrap(), [Result::Applied]);
    assert_eq!(redis::cmd("GET").arg(&key).query_async::<Vec<u8>>(&mut con).await.unwrap(), value);
    redis::cmd("DEL").arg(&key).query_async::<()>(&mut con).await.unwrap();
    select_db(&mut con, 0).await.unwrap();
    assert_eq!(transfer_keys(&mut con, 0, one, &moved, true).await.unwrap(), [Result::Applied]);
    assert_eq!(redis::cmd("EXISTS").arg(&key).query_async::<i64>(&mut con).await.unwrap(), 0);
    select_db(&mut con, 3).await.unwrap();
    assert_eq!(redis::cmd("DEL").arg(&key).query_async::<i64>(&mut con).await.unwrap(), 1);
}
