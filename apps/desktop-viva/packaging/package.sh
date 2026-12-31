#!/usr/bin/env bash
# Builds the client and its Rust library for the computer this runs on, and packages them in
# target/viva-packages: see "Packages" in ../README.md. Nothing is published, and signed only with
# a certificate from the environment (on macOS ad hoc without one).
set -euo pipefail
cd "$(dirname "$0")/.."
library=../../target/viva
arch=$(go env GOARCH)
# The macOS the library is compiled for; [mac] min_system in viva.toml is the client's.
export MACOSX_DEPLOYMENT_TARGET=12.0
cargo build --locked --profile viva -p dbx-viva-ffi

package() { go tool viva package --target "$(go env GOOS)" --arch "$arch" "$@"; }
# The program an AppImage starts with: https://github.com/AppImage/type2-runtime
appimage_runtime() {
	local machine=x86_64 hash=2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d
	if [ "$arch" = arm64 ]; then
		machine=aarch64 hash=00cbdfcf917cc6c0ff6d3347d59e0ca1f7f45a6df1a428a0d6d8a78664d87444
	fi
	runtime=$library/appimage-runtime-$machine
	if ! echo "$hash  $runtime" | sha256sum --check --status 2>/dev/null; then
		curl --fail --silent --show-error --location --retry 3 --output "$runtime" \
			"https://github.com/AppImage/type2-runtime/releases/download/20251108/runtime-$machine"
		echo "$hash  $runtime" | sha256sum --check --quiet
	fi
}

case $(go env GOOS) in
darwin)
	# Without a certificate the bundle is sealed ad hoc: the signature of the linker alone does
	# not cover its files, and macOS calls such a bundle damaged.
	if [ -z "${APPLE_SIGNING_IDENTITY:-}${APPLE_CERTIFICATE:-}" ]; then
		export APPLE_SIGNING_IDENTITY=-
	fi
	package --format app,dmg --file "$library/libdbx_viva_ffi.dylib=Frameworks/libdbx_viva_ffi.dylib"
	;;
windows)
	# The installer needs NSIS (https://nsis.sourceforge.io), which viva finds where it installs.
	package --format zip,nsis --file "$library/dbx_viva_ffi.dll=dbx_viva_ffi.dll"
	;;
linux)
	appimage_runtime
	package --format deb,appimage,tar.gz --appimage-runtime "$runtime" --file "$library/libdbx_viva_ffi.so=libdbx_viva_ffi.so"
	;;
esac
