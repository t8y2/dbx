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
/// without IPv6. The system then picks a port on the IPv4 loopback address.
pub fn pick_local_port() -> Option<u16> {
    portpicker::pick_unused_port().or_else(pick_ipv4_loopback_port)
}

fn pick_ipv4_loopback_port() -> Option<u16> {
    let listener = std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).ok()?;
    listener.local_addr().ok().map(|address| address.port())
}

#[cfg(test)]
mod tests {
    use super::{pick_ipv4_loopback_port, pick_local_port};
    use std::net::{Ipv4Addr, TcpListener};

    #[test]
    fn a_picked_tunnel_port_can_be_bound() {
        let port = pick_local_port().expect("a free local port");
        TcpListener::bind((Ipv4Addr::LOCALHOST, port)).expect("bind the picked port");
    }

    #[test]
    fn a_tunnel_port_is_found_without_ipv6() {
        let port = pick_ipv4_loopback_port().expect("a free IPv4 port");
        assert_ne!(port, 0);
        TcpListener::bind((Ipv4Addr::LOCALHOST, port)).expect("bind the picked port");
    }
}
