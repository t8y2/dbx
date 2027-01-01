//! The icons of plugins. Most are SVG files, which are drawn here: the application has no
//! reader for them.

use std::time::Duration;

use base64::Engine;
use resvg::tiny_skia::{Pixmap, Transform};
use resvg::usvg::{ImageHrefResolver, Options, Resolvers, Tree};
use serde::Deserialize;

use crate::session::Session;

/// The side of a drawn icon, for the largest place at twice its size.
const SIDE: u32 = 96;
const LARGEST: usize = 1 << 20;

#[derive(Deserialize)]
pub(crate) struct IconRequest {
    /// The plugin that has the icon in its package.
    id: String,
    /// A path in the package, or an address.
    icon: String,
}

/// An SVG file as a PNG one. What it refers to outside of itself is not read.
fn drawn(source: &[u8]) -> Result<Vec<u8>, String> {
    let image_href = ImageHrefResolver {
        resolve_data: ImageHrefResolver::default_data_resolver(),
        resolve_string: Box::new(|_, _, _| None),
    };
    let resolvers = Resolvers { image_href };
    let tree = Tree::from_data(source, &Options::default(), &resolvers).map_err(|error| error.to_string())?;
    let size = tree.size();
    let scale = SIDE as f32 / size.width().max(size.height());
    let shift = |side: f32| (SIDE as f32 - side * scale) / 2.0;
    let place = Transform::from_scale(scale, scale).post_translate(shift(size.width()), shift(size.height()));
    let mut picture = Pixmap::new(SIDE, SIDE).ok_or("No room for the icon")?;
    resvg::render(&tree, place, &mut picture.as_mut());
    picture.encode_png().map_err(|error| error.to_string())
}

async fn fetched(address: &str) -> Result<Vec<u8>, String> {
    let client = reqwest::Client::builder().timeout(Duration::from_secs(20)).build();
    let mut response = client
        .map_err(|error| error.to_string())?
        .get(address)
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|error| error.to_string())?;
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|error| error.to_string())? {
        bytes.extend_from_slice(&chunk);
        if bytes.len() > LARGEST {
            return Err("The icon is too large".into());
        }
    }
    Ok(bytes)
}

impl Session {
    /// An icon as a PNG file in base64.
    pub(crate) fn plugin_icon(&self, request: IconRequest) -> Result<String, String> {
        let source = if request.icon.starts_with("https://") {
            self.run(|_| async move { fetched(&request.icon).await })?
        } else {
            self.state.plugins.read_asset(&request.id, &request.icon)?.bytes
        };
        let picture = if source.starts_with(b"\x89PNG") { source } else { drawn(&source)? };
        Ok(base64::engine::general_purpose::STANDARD.encode(picture))
    }
}

#[cfg(test)]
mod tests {
    use super::drawn;

    #[test]
    fn an_icon_is_drawn_without_what_it_refers_to() {
        let source = br##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 10"><rect width="20" height="10" fill="#f00"/><image href="/etc/hostname" width="5" height="5"/></svg>"##;
        let picture = resvg::tiny_skia::Pixmap::decode_png(&drawn(source).unwrap()).unwrap();
        let red = |x, y| picture.pixel(x, y).is_some_and(|pixel| pixel.red() == 255 && pixel.alpha() == 255);
        assert!(red(48, 48) && !red(48, 10), "it is in the middle of its square");
        assert!(drawn(b"<html>").is_err());
    }
}
