pub struct PendingEvent {
    pub operation: i64,
    pub project: i64,
    pub app: i64,
    pub attempt: i64,
    pub occurred_at: i64,
}

#[async_trait::async_trait]
pub trait PluginEventStore: Send + Sync {
    /// Claim one due record with its committed delivery attempt.
    async fn claim(&self) -> anyhow::Result<Option<PendingEvent>>;
    /// Acknowledge or reschedule only when the attempt still owns the claim.
    async fn finish(&self, event: &PendingEvent, confirmed: bool) -> anyhow::Result<bool>;
}
