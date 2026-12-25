Based on tauri-plugin-updater 2.10.1. Keeps upstream licenses. Adds offline restore_update using the same construction as network check, verify using the configured signing key, and checks ShellExecuteW before Windows process exit. Cached metadata never supplies executable paths or runtime configuration. HTTP 429 asset errors expose Retry-After and X-RateLimit-Reset to the desktop retry policy.

The macOS updater stages user-writable installs beside the app and restores the previous bundle if the replacement fails.
