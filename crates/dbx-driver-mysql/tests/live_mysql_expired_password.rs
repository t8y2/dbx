use dbx_driver_mysql::mysql;
use mysql_async::prelude::Queryable;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

fn replace_url_credentials(admin_url: &str, user: &str, password: &str) -> String {
    let parsed = admin_url.strip_prefix("mysql://").expect("DBX_LIVE_MYSQL_EXPIRED_ADMIN_URL must start with mysql://");
    let (_, host_and_rest) = parsed.split_once('@').expect("admin URL must contain user:pass@host");
    let encoded_user = percent_encoding::utf8_percent_encode(user, percent_encoding::NON_ALPHANUMERIC);
    let encoded_pass = percent_encoding::utf8_percent_encode(password, percent_encoding::NON_ALPHANUMERIC);
    format!("mysql://{encoded_user}:{encoded_pass}@{host_and_rest}")
}

#[tokio::test]
#[ignore = "requires DBX_LIVE_MYSQL_EXPIRED_ADMIN_URL with CREATE USER privileges"]
async fn resets_expired_password_and_reconnects_on_live_mysql() {
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    let admin_url = std::env::var("DBX_LIVE_MYSQL_EXPIRED_ADMIN_URL").expect("set DBX_LIVE_MYSQL_EXPIRED_ADMIN_URL");
    let admin_pool = mysql::connect(&admin_url, Duration::from_secs(15)).await.unwrap();
    let mut admin_conn = mysql::get_conn_with_health_check(&admin_pool).await.unwrap();

    let version: String = admin_conn.query_first("SELECT VERSION()").await.unwrap().unwrap_or_default();
    let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() % 1_000_000;
    let user_basic = format!("dbx_exp_{nonce}");
    let old_pass = "OldPass_123!";
    let new_pass = "New'Pass\\456!";

    admin_conn.query_drop(format!("DROP USER IF EXISTS '{user_basic}'@'%'")).await.unwrap();
    admin_conn
        .query_drop(format!("CREATE USER '{user_basic}'@'%' IDENTIFIED BY '{old_pass}' PASSWORD EXPIRE"))
        .await
        .unwrap();
    admin_conn.query_drop(format!("GRANT SELECT ON testdb.* TO '{user_basic}'@'%'")).await.unwrap();

    let basic_result = async {
        let old_url = replace_url_credentials(&admin_url, &user_basic, old_pass);
        let connect_err = mysql::connect(&old_url, Duration::from_secs(15)).await.unwrap_err();
        assert!(
            mysql::is_mysql_password_expired_error(&connect_err),
            "expected expired password error on MySQL {version}, got: {connect_err}"
        );

        mysql::change_expired_password(&old_url, None, Some(old_pass), new_pass, Duration::from_secs(15))
            .await
            .map_err(|e| format!("basic reset failed on MySQL {version}: {e}"))?;

        let new_url = replace_url_credentials(&admin_url, &user_basic, new_pass);
        let user_pool = mysql::connect(&new_url, Duration::from_secs(15))
            .await
            .map_err(|e| format!("reconnect after reset failed on MySQL {version}: {e}"))?;
        let mut user_conn = mysql::get_conn_with_health_check(&user_pool).await.unwrap();
        let ping_val: Option<i64> = user_conn.query_first("SELECT 1").await.unwrap();
        assert_eq!(ping_val, Some(1));
        drop(user_conn);
        user_pool.disconnect().await.unwrap();
        Ok::<_, String>(())
    }
    .await;

    let _ = admin_conn.query_drop(format!("DROP USER IF EXISTS '{user_basic}'@'%'")).await;
    basic_result.unwrap();

    // MySQL 8.0.13+ supports per-account PASSWORD REQUIRE CURRENT (triggers ERROR 3892 unless REPLACE is sent).
    if version.starts_with("8.") || version.starts_with("9.") {
        let user_replace = format!("dbx_rep_{nonce}");
        let rep_old = "Old'Rep_123!";
        let rep_new = "NewRep_789!";
        admin_conn.query_drop(format!("DROP USER IF EXISTS '{user_replace}'@'%'")).await.unwrap();
        admin_conn
            .query_drop(format!(
                "CREATE USER '{user_replace}'@'%' IDENTIFIED BY 'Old\\'Rep_123!' PASSWORD EXPIRE PASSWORD REQUIRE CURRENT"
            ))
            .await
            .unwrap();
        admin_conn.query_drop(format!("GRANT SELECT ON testdb.* TO '{user_replace}'@'%'")).await.unwrap();

        let replace_result = async {
            let old_url = replace_url_credentials(&admin_url, &user_replace, rep_old);
            let connect_err = mysql::connect(&old_url, Duration::from_secs(15)).await.unwrap_err();
            assert!(
                mysql::is_mysql_password_expired_error(&connect_err),
                "expected expired password error (require current) on MySQL {version}, got: {connect_err}"
            );

            mysql::change_expired_password(&old_url, None, Some(rep_old), rep_new, Duration::from_secs(15))
                .await
                .map_err(|e| format!("REPLACE reset failed on MySQL {version}: {e}"))?;

            let new_url = replace_url_credentials(&admin_url, &user_replace, rep_new);
            let user_pool = mysql::connect(&new_url, Duration::from_secs(15))
                .await
                .map_err(|e| format!("reconnect after REPLACE reset failed on MySQL {version}: {e}"))?;
            let mut user_conn = mysql::get_conn_with_health_check(&user_pool).await.unwrap();
            let ping_val: Option<i64> = user_conn.query_first("SELECT 1").await.unwrap();
            assert_eq!(ping_val, Some(1));
            drop(user_conn);
            user_pool.disconnect().await.unwrap();
            Ok::<_, String>(())
        }
        .await;

        let _ = admin_conn.query_drop(format!("DROP USER IF EXISTS '{user_replace}'@'%'")).await;
        replace_result.unwrap();
    }

    drop(admin_conn);
    admin_pool.disconnect().await.unwrap();
}

#[tokio::test]
#[ignore = "requires DBX_LIVE_MYSQL_EXPIRED_ADMIN_URL with CREATE USER and SUPER/SYSTEM_VARIABLES_ADMIN privileges"]
async fn resets_expired_password_with_backslash_under_no_backslash_escapes_on_live_mysql() {
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    let admin_url = std::env::var("DBX_LIVE_MYSQL_EXPIRED_ADMIN_URL").expect("set DBX_LIVE_MYSQL_EXPIRED_ADMIN_URL");
    let admin_pool = mysql::connect(&admin_url, Duration::from_secs(15)).await.unwrap();
    let mut admin_conn = mysql::get_conn_with_health_check(&admin_pool).await.unwrap();

    let version: String = admin_conn.query_first("SELECT VERSION()").await.unwrap().unwrap_or_default();
    let original_global_sql_mode: String =
        admin_conn.query_first("SELECT @@GLOBAL.sql_mode").await.unwrap().unwrap_or_default();
    let new_global_sql_mode =
        if original_global_sql_mode.split(',').any(|m| m.eq_ignore_ascii_case("NO_BACKSLASH_ESCAPES")) {
            original_global_sql_mode.clone()
        } else if original_global_sql_mode.is_empty() {
            "NO_BACKSLASH_ESCAPES".to_string()
        } else {
            format!("{original_global_sql_mode},NO_BACKSLASH_ESCAPES")
        };

    admin_conn
        .query_drop(format!("SET GLOBAL sql_mode = '{}'", new_global_sql_mode.replace('\'', "''")))
        .await
        .unwrap();

    let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() % 1_000_000;
    let user_nbe = format!("dbx_nbe_{nonce}");
    let user_nbe_rep = format!("dbx_nber_{nonce}");
    let old_pass = r"Old\Back'1!";
    let new_pass = r"New\Back'2!";
    let rep_new_pass = r"Rep\Back'3!";
    let admin_session_sql_mode: String =
        admin_conn.query_first("SELECT @@SESSION.sql_mode").await.unwrap().unwrap_or_default();
    let admin_old_pass_literal =
        if admin_session_sql_mode.split(',').any(|m| m.eq_ignore_ascii_case("NO_BACKSLASH_ESCAPES")) {
            r"'Old\Back''1!'"
        } else {
            r"'Old\\Back\'1!'"
        };

    let test_result = async {
        admin_conn.query_drop(format!("DROP USER IF EXISTS '{user_nbe}'@'%'")).await.map_err(|e| e.to_string())?;
        admin_conn
            .query_drop(format!(
                "CREATE USER '{user_nbe}'@'%' IDENTIFIED BY {admin_old_pass_literal} PASSWORD EXPIRE"
            ))
            .await
            .map_err(|e| e.to_string())?;
        admin_conn
            .query_drop(format!("GRANT SELECT ON testdb.* TO '{user_nbe}'@'%'"))
            .await
            .map_err(|e| e.to_string())?;

        let old_url = replace_url_credentials(&admin_url, &user_nbe, old_pass);
        let connect_err = mysql::connect(&old_url, Duration::from_secs(15)).await.unwrap_err();
        if !mysql::is_mysql_password_expired_error(&connect_err) {
            return Err(format!("expected expired password error on MySQL {version}, got: {connect_err}"));
        }

        mysql::change_expired_password(&old_url, None, Some(old_pass), new_pass, Duration::from_secs(15))
            .await
            .map_err(|e| format!("NO_BACKSLASH_ESCAPES reset failed on MySQL {version}: {e}"))?;

        let new_url = replace_url_credentials(&admin_url, &user_nbe, new_pass);
        let user_pool = mysql::connect(&new_url, Duration::from_secs(15))
            .await
            .map_err(|e| format!("reconnect with original backslash password failed on MySQL {version}: {e}"))?;
        let mut user_conn = mysql::get_conn_with_health_check(&user_pool).await.map_err(|e| e.to_string())?;
        let ping_val: Option<i64> = user_conn.query_first("SELECT 1").await.map_err(|e| e.to_string())?;
        assert_eq!(ping_val, Some(1));
        drop(user_conn);
        user_pool.disconnect().await.map_err(|e| e.to_string())?;

        if version.starts_with("8.") || version.starts_with("9.") {
            admin_conn
                .query_drop(format!("DROP USER IF EXISTS '{user_nbe_rep}'@'%'"))
                .await
                .map_err(|e| e.to_string())?;
            admin_conn
                .query_drop(format!(
                    "CREATE USER '{user_nbe_rep}'@'%' IDENTIFIED BY {admin_old_pass_literal} PASSWORD EXPIRE PASSWORD REQUIRE CURRENT"
                ))
                .await
                .map_err(|e| e.to_string())?;
            admin_conn
                .query_drop(format!("GRANT SELECT ON testdb.* TO '{user_nbe_rep}'@'%'"))
                .await
                .map_err(|e| e.to_string())?;

            let old_rep_url = replace_url_credentials(&admin_url, &user_nbe_rep, old_pass);
            mysql::change_expired_password(&old_rep_url, None, Some(old_pass), rep_new_pass, Duration::from_secs(15))
                .await
                .map_err(|e| format!("NO_BACKSLASH_ESCAPES REPLACE reset failed on MySQL {version}: {e}"))?;

            let new_rep_url = replace_url_credentials(&admin_url, &user_nbe_rep, rep_new_pass);
            let rep_pool = mysql::connect(&new_rep_url, Duration::from_secs(15))
                .await
                .map_err(|e| format!("reconnect after NO_BACKSLASH_ESCAPES REPLACE failed on MySQL {version}: {e}"))?;
            let mut rep_conn = mysql::get_conn_with_health_check(&rep_pool).await.map_err(|e| e.to_string())?;
            let rep_ping: Option<i64> = rep_conn.query_first("SELECT 1").await.map_err(|e| e.to_string())?;
            assert_eq!(rep_ping, Some(1));
            drop(rep_conn);
            rep_pool.disconnect().await.map_err(|e| e.to_string())?;
        }

        Ok::<_, String>(())
    }
    .await;

    let _ = admin_conn.query_drop(format!("DROP USER IF EXISTS '{user_nbe}'@'%'")).await;
    let _ = admin_conn.query_drop(format!("DROP USER IF EXISTS '{user_nbe_rep}'@'%'")).await;
    let _ = admin_conn
        .query_drop(format!("SET GLOBAL sql_mode = '{}'", original_global_sql_mode.replace('\'', "''")))
        .await;
    drop(admin_conn);
    admin_pool.disconnect().await.unwrap();

    test_result.unwrap();
}
