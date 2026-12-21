//! 消除对 glibc 2.29 的依赖。
//!
//! Rust std 的 `Command::current_dir()` 在 glibc 上会引用
//! `posix_spawn_file_actions_addchdir_np`（glibc 2.29 新增）。只要这个符号出现在
//! 导入表里，二进制就会要求 `GLIBC_2.29`，在 UOS 20（glibc 2.28.34）和龙芯麒麟
//! （2.28）上直接起不来：
//!
//! ```text
//! version `GLIBC_2.29' not found (required by .../bin/dbx-desktop)
//! ```
//!
//! 这里在可执行文件里自行定义同名符号，让链接器不再生成对外部 glibc 的版本需求。
//! 运行期影响为零：外壳启动后端时设置了 `pre_exec`（独立进程组），std 的
//! `can_use_posix_spawn()` 因此恒为 false，走 fork/exec 路径，且我们也不再调用
//! `Command::current_dir()`（工作目录由 `DBX_DATA_DIR` 显式指定）。
//! 万一将来有人重新启用 `current_dir` 而走到了 posix_spawn 快路径，这个桩会返回
//! `ENOSYS`，让问题以明确错误暴露，而不是静默在旧 glibc 上崩溃。

#[cfg(all(target_os = "linux", target_env = "gnu"))]
mod imp {
    use std::os::raw::{c_char, c_int};

    // glibc: int posix_spawn_file_actions_addchdir_np(posix_spawn_file_actions_t *, const char *);
    #[no_mangle]
    pub unsafe extern "C" fn posix_spawn_file_actions_addchdir_np(
        _file_actions: *mut libc::posix_spawn_file_actions_t,
        _path: *const c_char,
    ) -> c_int {
        libc::ENOSYS
    }
}
