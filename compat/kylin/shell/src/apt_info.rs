// Read local metadata only. Do not copy source URLs, priorities or unrelated packages.
const PACKAGES: [&str; 2] = ["libgtk-3-0", "libwebkit2gtk-4.0-37"];

pub fn versions() -> Vec<String> {
    let result = std::process::Command::new("/usr/bin/timeout")
        .args(["-k", "1", "1", "/usr/bin/apt-cache", "policy"])
        .args(PACKAGES)
        .env("LC_ALL", "C")
        .output();
    match result {
        Ok(out) if out.status.success() => parse(&String::from_utf8_lossy(&out.stdout)),
        _ => Vec::new(),
    }
}

fn parse(output: &str) -> Vec<String> {
    let mut rows = Vec::new();
    let mut package = None;
    for line in output.lines() {
        if !line.starts_with(char::is_whitespace) {
            let name = line.split(':').next().unwrap_or_default();
            package = PACKAGES.contains(&name).then_some(name);
            continue;
        }
        let Some(name) = package else { continue };
        let Some((field, value)) = line.trim().split_once(": ") else { continue };
        if matches!(field, "Installed" | "Candidate")
            && (value == "(none)"
                || (!value.is_empty()
                    && value.len() <= 128
                    && value.bytes().all(|c| c.is_ascii_alphanumeric() || b".:+~-".contains(&c))))
        {
            rows.push(format!("{name} {field}={value}"));
        }
    }
    rows
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_requested_package_versions_are_shared() {
        let text = "libgtk-3-0:amd64:\n  Installed: 3.24.24-4\n  Candidate: 3.24.24-4\n    500 https://internal/\nother:\n  Installed: 1\nlibwebkit2gtk-4.0-37:\n  Installed: (none)\n  Candidate: 1:2.38.6+deb~1\n  Candidate: https://internal/";
        assert_eq!(
            parse(text),
            [
                "libgtk-3-0 Installed=3.24.24-4",
                "libgtk-3-0 Candidate=3.24.24-4",
                "libwebkit2gtk-4.0-37 Installed=(none)",
                "libwebkit2gtk-4.0-37 Candidate=1:2.38.6+deb~1"
            ]
        );
        assert!(parse("").is_empty());
    }
}
