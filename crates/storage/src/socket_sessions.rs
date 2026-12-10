use crate::domain::Project;
use crate::domain::Result;
use crate::identity::Actor;

#[derive(Clone, Copy)]
pub enum StreamSlot {
    Watch,
    Logs,
}

#[async_trait::async_trait]
pub trait SocketSessionStore: Send + Sync {
    async fn issue_socket_ticket(&self, hash: &[u8; 32], origin: &str, actor: &Actor)
    -> Result<()>;
    async fn redeem_socket_ticket(&self, hash: &[u8; 32], origin: &str) -> Result<Actor>;
    async fn renew_socket_session(&self, hash: &[u8; 32]) -> Result<()>;
    async fn close_socket_session(&self, hash: &[u8; 32]) -> Result<()>;
    async fn set_socket_stream(
        &self,
        hash: &[u8; 32],
        slot: StreamSlot,
        project: Option<Project>,
    ) -> Result<()>;
}
