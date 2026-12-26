#![recursion_limit = "256"]

pub use dbx_platform::path_utils;
pub use dbx_types::{models, types};

pub mod db;
pub mod ddl_scan;
pub mod dns_cache;
pub mod document_result;
pub mod elasticsearch_sql;
pub mod execution;
pub mod file_validator;
pub mod http_tunnel;
pub mod navicat_mysql_tunnel;
pub mod query_messages;
pub mod runtime_config;
pub mod sqlyog_mysql_tunnel;
pub mod ssh_config;
pub mod ssh_host_key;
pub mod wkb;

/// A free port for a local tunnel.
///
/// `portpicker` only accepts ports that are also free on IPv6, so it finds none on a computer
/// without IPv6. The system then picks a port that is free on every IPv4 address, because a
/// tunnel may also listen for the local network.
pub fn pick_local_port() -> Option<u16> {
    or_ipv4_port(portpicker::pick_unused_port())
}

fn or_ipv4_port(picked: Option<u16>) -> Option<u16> {
    picked.or_else(|| {
        let listener = std::net::TcpListener::bind((std::net::Ipv4Addr::UNSPECIFIED, 0)).ok()?;
        listener.local_addr().ok().map(|address| address.port())
    })
}

#[cfg(test)]
mod tests {
    use super::{or_ipv4_port, pick_local_port};
    use std::net::{Ipv4Addr, TcpListener};

    #[test]
    fn a_picked_tunnel_port_can_be_bound() {
        // `None` is what `portpicker` returns without IPv6.
        for port in [pick_local_port(), or_ipv4_port(None)] {
            let port = port.expect("a free local port");
            assert_ne!(port, 0);
            for address in [Ipv4Addr::LOCALHOST, Ipv4Addr::UNSPECIFIED] {
                TcpListener::bind((address, port)).expect("bind the picked port");
            }
        }
        assert_eq!(or_ipv4_port(Some(1)), Some(1), "a port that was found is kept");
    }
}
