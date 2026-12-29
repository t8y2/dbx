//! 系统托盘（StatusNotifierItem / dbusmenu）。
//!
//! 只用纯 Rust 的 `ksni`（底层走 `dbus`），不依赖 GTK 的 libappindicator —— 麒麟/UOS
//! 上只有旧版 `libappindicator3` 且不一定带开发头文件，走 SNI 更稳。
//! UKUI/Deepin 面板都实现了 `org.kde.StatusNotifierWatcher`。

use std::path::Path;
use std::sync::mpsc::Sender;

use ksni::menu::{MenuItem, StandardItem};
use ksni::{Icon, Tray, TrayService};

/// 托盘发给主线程的命令。
#[derive(Clone, Copy, Debug)]
pub enum TrayCommand {
    Show,
    Quit,
    Available(bool),
}

struct DbxTray {
    tx: Sender<TrayCommand>,
    icons: Vec<Icon>,
}

impl Tray for DbxTray {
    fn watcher_online(&self) {
        let _ = self.tx.send(TrayCommand::Available(true));
    }

    fn watcher_offine(&self) -> bool {
        let _ = self.tx.send(TrayCommand::Available(false));
        true
    }

    fn id(&self) -> String {
        "com.dbx.desktop".to_string()
    }

    fn title(&self) -> String {
        "DBX".to_string()
    }

    fn icon_name(&self) -> String {
        // 安装器会把图标注册到 hicolor 主题（hicolor/*/apps/dbx.png），
        // 面板既可用主题名、也可用下面的 pixmap。
        "dbx".to_string()
    }

    fn icon_pixmap(&self) -> Vec<Icon> {
        self.icons.clone()
    }

    fn menu(&self) -> Vec<MenuItem<Self>> {
        let show_tx = self.tx.clone();
        let quit_tx = self.tx.clone();
        let show = StandardItem {
            label: "显示主窗口".to_string(),
            activate: Box::new(move |_| {
                let _ = show_tx.send(TrayCommand::Show);
            }),
            ..Default::default()
        };
        let quit = StandardItem {
            label: "退出 DBX".to_string(),
            activate: Box::new(move |_| {
                let _ = quit_tx.send(TrayCommand::Quit);
            }),
            ..Default::default()
        };
        vec![show.into(), MenuItem::Separator, quit.into()]
    }

    fn activate(&mut self, _x: i32, _y: i32) {
        let _ = self.tx.send(TrayCommand::Show);
    }
}

/// 使用 run 处理总线不可用的错误。ksni 0.2 的 spawn 会在连接失败时 panic。
pub fn spawn(icon_path: Option<&Path>, tx: Sender<TrayCommand>) {
    let icons = icon_path.map(load_icons).unwrap_or_default();
    if icons.is_empty() {
        eprintln!("[dbx-shell] 托盘图标加载失败，托盘将使用面板默认图标");
    } else {
        eprintln!("[dbx-shell] 托盘图标已加载 {} 个尺寸", icons.len());
    }
    let service = TrayService::new(DbxTray { tx: tx.clone(), icons });
    std::thread::spawn(move || {
        if let Err(error) = service.run() {
            eprintln!("[dbx-shell] 托盘不可用：{error}");
        }
        let _ = tx.send(TrayCommand::Available(false));
    });
}

/// 面板通常按 22/24/32 取图标，尺寸差太多会被缩放成糊图或直接忽略。
/// 这里输出一组贴近面板尺寸的 pixmap。
fn load_icons(path: &Path) -> Vec<Icon> {
    let Ok(source) = image::open(path) else { return Vec::new() };
    let mut icons = Vec::new();
    for size in [22u32, 24, 32, 48] {
        let scaled = source.resize_exact(size, size, image::imageops::FilterType::Lanczos3).to_rgba8();
        let mut data = Vec::with_capacity((size * size * 4) as usize);
        for pixel in scaled.pixels() {
            let [r, g, b, a] = pixel.0;
            data.extend_from_slice(&[a, r, g, b]);
        }
        icons.push(Icon { width: size as i32, height: size as i32, data });
    }
    icons
}
