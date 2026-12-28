//! Native-dialog messages for Windows startup failures, centralized for i18n.
//!
//! Startup-failure dialogs are shown before the webview exists (a missing or
//! damaged or outdated WebView2 runtime, or a window that never appears), so they cannot use
//! the frontend i18n resources. The Rust side keeps a small catalog here instead
//! of hard-coding `if locale.starts_with("zh")` branches at every call site.
//!
//! Coverage follows the existing native-UI precedent (`tray_menu_labels_for_locale`
//! in `lib.rs`): Simplified Chinese, Traditional Chinese, French and English are
//! translated; every other locale falls back to English. The frontend locales
//! remain the authoritative translation source for in-app text.
//!
//! Placeholders in templates:
//! - `{{log}}`  — full path of `startup.log`
//! - `{{url}}`  — download page for the appropriate installer
//! - `{{version}}` / `{{minimum}}` — current and minimum versions in the outdated-runtime dialog
//! - `{{detail}}` — technical data-directory error shown in the data-dir dialog

/// Messages for one language. Templates contain `{{log}}` / `{{url}}` placeholders.
pub(crate) struct StartupMessages {
    pub title: &'static str,
    /// Official download page in this language. A page rather than a file link:
    /// the dialog is built into the binary, which cannot know which release
    /// directory its package was published under, and it must still work after
    /// newer versions replace this one.
    pub download_page_url: &'static str,
    pub missing_runtime: &'static str,
    pub damaged_runtime: &'static str,
    pub outdated_runtime: &'static str,
    pub compatibility_failed: &'static str,
    pub recovery_disabled: &'static str,
    pub data_dir_error: &'static str,
}

impl StartupMessages {
    pub(crate) fn render_outdated_runtime(&self, version: &str, minimum_major: u32, log_path: &str) -> String {
        let template =
            self.outdated_runtime.replace("{{version}}", version).replace("{{minimum}}", &minimum_major.to_string());
        render_template(&template, log_path, self.download_page_url)
    }

    /// Renders a fatal data-directory error (malformed `--data-dir`, unwritable
    /// profile directory) shown before the webview exists.
    pub(crate) fn render_data_dir_error(&self, detail: &str) -> String {
        self.data_dir_error.replace("{{detail}}", detail)
    }

    /// Fills the template placeholders. Unknown placeholders are left untouched
    /// so a translation mistake is visible instead of silently producing an empty
    /// dialog.
    pub(crate) fn render(&self, template: &'static str, log_path: &str, download_url: &str) -> String {
        render_template(template, log_path, download_url)
    }
}

fn render_template(template: &str, log_path: &str, download_url: &str) -> String {
    template.replace("{{log}}", log_path).replace("{{url}}", download_url)
}

const EN: StartupMessages = StartupMessages {
    title: "DBX could not start",
    download_page_url: "https://dbxio.com/en",
    missing_runtime: "【DBX could not start】\nWebView2 is missing, so DBX cannot show its window.\n\nDownload the Windows 10 offline package from the DBX website and install it (the offline package bundles WebView2, no internet required). Click Yes to open the download page:\n{{url}}\n\nIf it still fails, send this log to the maintainer:\n{{log}}",
    damaged_runtime: "【DBX could not start】\nThe WebView2 runtime is damaged, so DBX cannot show its window.\n\nDownload the Windows 10 offline package from the DBX website and install it (it bundles WebView2 and repairs it during setup). Click Yes to open the download page:\n{{url}}\n\nIf it still fails, send this log to the maintainer:\n{{log}}",
    outdated_runtime: "Your WebView2 Runtime version is too old to start DBX.\n\nDetected version: {{version}}\nRequired version: {{minimum}} or later\n\nOpen the DBX website and choose the Windows 10 intranet installer. It includes WebView2, so you do not need a separate installer. On Windows 7, choose the Windows 7 dedicated installer. Click Yes to open the download page.\n{{url}}\n\nIf DBX still fails to start, send this log to the maintainer.\n{{log}}",
    compatibility_failed: "DBX tried several startup compatibility methods, but the main window still did not appear.\n\nIf the system WebView2 Runtime cannot start, for example because security software is blocking it, try the dedicated Windows 7 installer for x64 from the DBX website. It runs with the included WebView2 Runtime.\n{{url}}\n\nClick Yes to find the startup log and send it to the maintainer.\n{{log}}",
    recovery_disabled: "【DBX could not start】\nThe main window did not appear and automatic compatibility retries are disabled in this environment.\n\nSend this log to the maintainer for diagnosis. Click Yes to open the log folder:\n{{log}}",
    data_dir_error: "【DBX could not start】\nThe DBX data directory cannot be used:\n{{detail}}\n\nWhen launching with --data-dir, pass an absolute directory path you can write to (for example: dbx.exe --data-dir \"D:\\DBX\\profile2\"). If DBX_DATA_DIR is set, make sure it points to a writable directory.",
};

const ZH_CN: StartupMessages = StartupMessages {
    title: "DBX 无法启动",
    download_page_url: "https://dbxio.com/cn",
    missing_runtime: "【DBX 无法启动】\n缺少 WebView2 运行时，DBX 无法显示主界面。\n\n请到 DBX 官网下载「Windows 10 离线版」安装（离线版自带 WebView2，无需联网），点“是”打开下载页：\n{{url}}\n\n如仍有问题，请把启动日志发给维护者：\n{{log}}",
    damaged_runtime: "【DBX 无法启动】\nWebView2 运行时已损坏，DBX 无法显示主界面。\n\n请到 DBX 官网下载「Windows 10 离线版」重新安装（安装时会自动修复），点“是”打开下载页：\n{{url}}\n\n如仍有问题，请把启动日志发给维护者：\n{{log}}",
    outdated_runtime: "WebView2 运行时版本过低，DBX 无法启动。\n\n检测到的版本：{{version}}\n最低要求：{{minimum}} 或更高版本\n\n请到 DBX 官网，选择「Windows10内网环境安装包」（Win10 离线包），安装包自带 WebView2。Windows 7 用户请选择 Win7 专用包。点“是”打开下载页。\n{{url}}\n\n如果安装后仍无法启动，请把这份日志发给维护者。\n{{log}}",
    compatibility_failed: "DBX 已自动尝试多种兼容启动方式，主窗口仍未显示。\n\n如果系统的 WebView2 无法启动（例如被安全软件拦截），可到 DBX 官网试用 Win7 专用包（x64）。专用包使用自带的 WebView2。\n{{url}}\n\n点“是”找到启动日志，并发给维护者排查。\n{{log}}",
    recovery_disabled: "【DBX 无法启动】\n主窗口没有显示，且当前环境没有继续自动尝试兼容启动方式。\n\n请把启动日志发给维护者排查，点“是”打开日志所在文件夹：\n{{log}}",
    data_dir_error: "【DBX 无法启动】\n无法使用 DBX 数据目录：\n{{detail}}\n\n使用 --data-dir 启动时，请传入可写入的绝对目录路径（例如：dbx.exe --data-dir \"D:\\DBX\\profile2\"）；配置了 DBX_DATA_DIR 时，请确认它指向可写入的目录。",
};

const ZH_TW: StartupMessages = StartupMessages {
    title: "DBX 無法啟動",
    download_page_url: "https://dbxio.com/cn",
    missing_runtime: "【DBX 無法啟動】\n缺少 WebView2 執行階段，DBX 無法顯示主視窗。\n\n請到 DBX 官網下載「Windows 10 離線版」安裝（離線版自帶 WebView2，無需連網），點「是」開啟下載頁：\n{{url}}\n\n若仍有問題，請把啟動日誌寄給維護者：\n{{log}}",
    damaged_runtime: "【DBX 無法啟動】\nWebView2 執行階段已損壞，DBX 無法顯示主視窗。\n\n請到 DBX 官網下載「Windows 10 離線版」重新安裝（安裝時會自動修復），點「是」開啟下載頁：\n{{url}}\n\n若仍有問題，請把啟動日誌寄給維護者：\n{{log}}",
    outdated_runtime: "WebView2 執行階段版本過低，DBX 無法啟動。\n\n偵測到的版本：{{version}}\n最低需求：{{minimum}} 或更新版本\n\n請到 DBX 官網選擇 Windows 10 離線安裝套件，套件內已包含 WebView2。Windows 7 使用者請選擇 Win7 專用套件。點選「是」開啟下載頁面。\n{{url}}\n\n如果安裝後仍無法啟動，請把這份日誌寄給維護者。\n{{log}}",
    compatibility_failed: "DBX 已自動嘗試多種相容啟動方式，主視窗仍未顯示。\n\n如果系統的 WebView2 無法啟動（例如遭安全軟體封鎖），可到 DBX 官網試用 Win7 專用套件（x64）。專用套件使用內附的 WebView2。\n{{url}}\n\n點選「是」找到啟動日誌，並寄給維護者排查。\n{{log}}",
    recovery_disabled: "【DBX 無法啟動】\n主視窗沒有顯示，且目前環境沒有繼續自動嘗試相容啟動方式。\n\n請把啟動日誌寄給維護者排查，點「是」開啟日誌所在資料夾：\n{{log}}",
    data_dir_error: "【DBX 無法啟動】\n無法使用 DBX 資料目錄：\n{{detail}}\n\n使用 --data-dir 啟動時，請傳入可寫入的絕對目錄路徑（例如：dbx.exe --data-dir \"D:\\DBX\\profile2\"）；設定了 DBX_DATA_DIR 時，請確認它指向可寫入的目錄。",
};

const FR: StartupMessages = StartupMessages {
    title: "DBX n'a pas pu démarrer",
    download_page_url: "https://dbxio.com/en",
    missing_runtime: "【DBX n'a pas pu démarrer】\nWebView2 est manquant, DBX ne peut donc pas afficher sa fenêtre.\n\nTéléchargez le paquet hors ligne Windows 10 depuis le site de DBX et installez-le (le paquet hors ligne inclut WebView2, aucune connexion Internet requise). Cliquez sur Oui pour ouvrir la page de téléchargement :\n{{url}}\n\nSi le problème persiste, envoyez ce journal au mainteneur :\n{{log}}",
    damaged_runtime: "【DBX n'a pas pu démarrer】\nLe runtime WebView2 est endommagé, DBX ne peut donc pas afficher sa fenêtre.\n\nTéléchargez le paquet hors ligne Windows 10 depuis le site de DBX et installez-le (il inclut WebView2 et le répare pendant l'installation). Cliquez sur Oui pour ouvrir la page de téléchargement :\n{{url}}\n\nSi le problème persiste, envoyez ce journal au mainteneur :\n{{log}}",
    outdated_runtime: "Votre version de WebView2 Runtime est trop ancienne pour démarrer DBX.\n\nVersion détectée : {{version}}\nVersion requise : {{minimum}} ou ultérieure\n\nOuvrez le site de DBX et choisissez l'installeur intranet Windows 10. Il inclut WebView2, vous n'avez donc pas besoin d'un installeur séparé. Sous Windows 7, choisissez l'installeur dédié Windows 7. Cliquez sur Oui pour ouvrir la page de téléchargement.\n{{url}}\n\nSi DBX ne démarre toujours pas, envoyez ce journal au mainteneur.\n{{log}}",
    compatibility_failed: "DBX a essayé plusieurs méthodes de compatibilité au démarrage, mais la fenêtre principale ne s'est toujours pas affichée.\n\nSi le WebView2 Runtime du système ne peut pas démarrer, par exemple parce qu'un logiciel de sécurité le bloque, essayez l'installeur dédié Windows 7 pour x64 depuis le site de DBX. Il fonctionne avec le WebView2 Runtime inclus.\n{{url}}\n\nCliquez sur Oui pour trouver le journal de démarrage et l'envoyer au mainteneur.\n{{log}}",
    recovery_disabled: "【DBX n'a pas pu démarrer】\nLa fenêtre principale ne s'est pas affichée et les nouvelles tentatives automatiques de compatibilité sont désactivées dans cet environnement.\n\nEnvoyez ce journal au mainteneur pour diagnostic. Cliquez sur Oui pour ouvrir le dossier du journal :\n{{log}}",
    data_dir_error: "【DBX n'a pas pu démarrer】\nLe répertoire de données de DBX est inutilisable :\n{{detail}}\n\nAvec --data-dir, indiquez un répertoire absolu accessible en écriture (par exemple : dbx.exe --data-dir \"D:\\DBX\\profile2\"). Si DBX_DATA_DIR est défini, vérifiez qu'il pointe vers un répertoire accessible en écriture.",
};

/// Normalize a BCP-47-ish locale tag and pick a catalog. Unknown locales fall
/// back to English, matching the existing native-UI behaviour.
pub(crate) fn messages_for_locale(locale: &str) -> &'static StartupMessages {
    let normalized = locale.trim().to_ascii_lowercase().replace('_', "-");
    if normalized.starts_with("zh") {
        // Traditional Chinese for Taiwan/Hong Kong/Macau and explicit Hant tags;
        // everything else Chinese is Simplified.
        if normalized.contains("-tw")
            || normalized.contains("-hk")
            || normalized.contains("-mo")
            || normalized.contains("hant")
        {
            return &ZH_TW;
        }
        return &ZH_CN;
    }
    if normalized == "fr" || normalized.starts_with("fr-") {
        return &FR;
    }
    &EN
}

/// Catalog for the current system locale.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(crate) fn current() -> &'static StartupMessages {
    messages_for_locale(&sys_locale::get_locale().unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use super::messages_for_locale;

    #[test]
    fn chinese_locales_are_split_between_simplified_and_traditional() {
        assert_eq!(messages_for_locale("zh-CN").title, "DBX 无法启动");
        assert_eq!(messages_for_locale("zh_CN").title, "DBX 无法启动");
        assert_eq!(messages_for_locale("zh-TW").title, "DBX 無法啟動");
        assert_eq!(messages_for_locale("zh-HK").title, "DBX 無法啟動");
        assert_eq!(messages_for_locale("zh-Hant").title, "DBX 無法啟動");
    }

    #[test]
    fn french_locales_are_translated() {
        assert_eq!(messages_for_locale("fr-FR").title, "DBX n'a pas pu démarrer");
        assert_eq!(messages_for_locale("fr_FR").title, "DBX n'a pas pu démarrer");
        assert_eq!(messages_for_locale("fr").title, "DBX n'a pas pu démarrer");
    }

    #[test]
    fn unsupported_locales_fall_back_to_english() {
        assert_eq!(messages_for_locale("ja").title, "DBX could not start");
        assert_eq!(messages_for_locale("").title, "DBX could not start");
        assert_eq!(messages_for_locale("de-DE").title, "DBX could not start");
    }

    #[test]
    fn templates_render_both_placeholders() {
        let messages = messages_for_locale("zh-CN");
        let rendered =
            messages.render(messages.missing_runtime, r"C:\logs\startup.log", "https://example.test/setup.exe");
        assert!(rendered.contains(r"C:\logs\startup.log"));
        assert!(rendered.contains("https://example.test/setup.exe"));
        assert!(!rendered.contains("{{log}}"));
        assert!(!rendered.contains("{{url}}"));
    }

    #[test]
    fn outdated_runtime_dialog_shows_versions_and_dbx_download() {
        for (locale, offline_package, win7_package) in [
            ("zh-CN", "Windows10内网环境安装包", "Win7 专用包"),
            ("zh-TW", "Windows 10 離線安裝套件", "Win7 專用套件"),
            ("fr-FR", "installeur intranet Windows 10", "installeur dédié Windows 7"),
            ("en-US", "Windows 10 intranet installer", "Windows 7 dedicated installer"),
        ] {
            let messages = messages_for_locale(locale);
            let rendered = messages.render_outdated_runtime("90.0.818.66", 99, r"C:\logs\startup.log");
            for expected in
                ["90.0.818.66", "99", messages.download_page_url, r"C:\logs\startup.log", offline_package, win7_package]
            {
                assert!(rendered.contains(expected), "{locale}: missing {expected}");
            }
            assert!(!rendered.contains("{{"), "{locale}: unresolved placeholder");
        }
    }

    #[test]
    fn compatibility_failure_shows_dbx_download_and_keeps_log_instructions() {
        for (locale, package) in [
            ("zh-CN", "Win7 专用包"),
            ("zh-TW", "Win7 專用套件"),
            ("fr-FR", "installeur dédié Windows 7"),
            ("en-US", "dedicated Windows 7 installer"),
        ] {
            let messages = messages_for_locale(locale);
            let log_path = r"C:\logs\startup.log";
            let rendered = messages.render(messages.compatibility_failed, log_path, messages.download_page_url);
            for expected in [package, log_path, messages.download_page_url] {
                assert!(rendered.contains(expected), "{locale}: missing {expected}");
            }
            assert!(!rendered.contains("{{"), "{locale}: unresolved placeholder");
        }
    }

    #[test]
    fn download_page_follows_the_message_language() {
        assert_eq!(messages_for_locale("zh-CN").download_page_url, "https://dbxio.com/cn");
        assert_eq!(messages_for_locale("zh-TW").download_page_url, "https://dbxio.com/cn");
        assert_eq!(messages_for_locale("fr-FR").download_page_url, "https://dbxio.com/en");
        assert_eq!(messages_for_locale("en-US").download_page_url, "https://dbxio.com/en");
        assert_eq!(messages_for_locale("").download_page_url, "https://dbxio.com/en");
    }

    #[test]
    fn every_catalog_has_no_untranslated_placeholders_missing() {
        for messages in [&super::EN, &super::ZH_CN, &super::ZH_TW, &super::FR] {
            for template in [
                messages.missing_runtime,
                messages.damaged_runtime,
                messages.compatibility_failed,
                messages.recovery_disabled,
            ] {
                assert!(template.contains("{{log}}"));
                assert!(!messages.title.is_empty());
            }
            assert!(messages.data_dir_error.contains("{{detail}}"));
            assert!(messages.data_dir_error.contains("--data-dir"));
        }
    }

    #[test]
    fn data_dir_error_dialog_renders_the_detail_line() {
        for messages in [&super::EN, &super::ZH_CN, &super::ZH_TW, &super::FR] {
            let detail = r#"--data-dir requires an absolute path: D:\DBX\profile2"#;
            let rendered = messages.render_data_dir_error(detail);
            assert!(rendered.contains(detail));
            assert!(!rendered.contains("{{detail}}"));
        }
    }
}
