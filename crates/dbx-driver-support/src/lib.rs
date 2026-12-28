#![recursion_limit = "256"]

use std::{io, net::Ipv4Addr};
use tokio::net::TcpListener;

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

/// Binds and holds the IPv4 listener a tunnel will use. Port zero lets the
/// OS assign an available port as part of binding that listener.
pub async fn bind_ipv4_tunnel_listener(address: Ipv4Addr, port: u16) -> io::Result<(TcpListener, u16)> {
    let listener = TcpListener::bind((address, port)).await?;
    let local_port = listener.local_addr()?.port();
    Ok((listener, local_port))
}

#[cfg(test)]
mod tests {
    use super::{bind_ipv4_tunnel_listener, io, Ipv4Addr};
    use std::net::SocketAddr;

    #[tokio::test]
    async fn automatic_tunnel_ports_stay_bound_on_the_requested_address() {
        for address in [Ipv4Addr::LOCALHOST, Ipv4Addr::UNSPECIFIED] {
            let (first, first_port) = bind_ipv4_tunnel_listener(address, 0).await.unwrap();
            let (second, second_port) = bind_ipv4_tunnel_listener(address, 0).await.unwrap();

            assert_ne!(first_port, 0);
            assert_ne!(second_port, 0);
            assert_ne!(first_port, second_port);
            assert_eq!(first.local_addr().unwrap(), SocketAddr::from((address, first_port)));
            assert_eq!(second.local_addr().unwrap(), SocketAddr::from((address, second_port)));
            assert_eq!(
                bind_ipv4_tunnel_listener(address, first_port).await.unwrap_err().kind(),
                io::ErrorKind::AddrInUse
            );
        }
    }
}
