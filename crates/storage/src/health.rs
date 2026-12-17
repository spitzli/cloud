use crate::domain::Result;

#[async_trait::async_trait]
pub trait HealthStore: Send + Sync {
    async fn healthy(&self) -> Result<()>;
}
