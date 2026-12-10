use std::{future::Future, pin::Pin};
use wire::queue::QueueMessage;

pub type Publish<'a> = Pin<Box<dyn Future<Output = anyhow::Result<()>> + Send + 'a>>;

/// One configured queue. Publishing returns success only on durable broker
/// confirmation. An uncertain outcome is retried using the same message ID.
pub trait Queue: Send {
    fn publish<'a>(&'a mut self, message: &'a QueueMessage) -> Publish<'a>;
}

pub fn validate_message(message: &QueueMessage) -> anyhow::Result<()> {
    anyhow::ensure!(
        (1..=128).contains(&message.message_id.len())
            && (1..=128).contains(&message.topic.len())
            && (1..=256 * 1024).contains(&message.payload.len()),
        "invalid outbound queue message"
    );
    Ok(())
}

impl<T: Queue + ?Sized> Queue for Box<T> {
    fn publish<'a>(&'a mut self, message: &'a QueueMessage) -> Publish<'a> {
        (**self).publish(message)
    }
}
