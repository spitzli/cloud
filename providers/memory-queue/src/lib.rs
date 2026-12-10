//! A bounded, process-local queue for transient messages.
//! The durable outbox requires a publisher implementing `provider::queue::Queue`.

use provider::queue::validate_message;
use tokio::sync::mpsc::{self, Receiver, Sender};
use wire::queue::QueueMessage;

#[derive(Clone)]
pub struct MemoryQueue {
    sender: Sender<QueueMessage>,
}

impl MemoryQueue {
    pub fn bounded(capacity: usize) -> anyhow::Result<(Self, Receiver<QueueMessage>)> {
        anyhow::ensure!(
            (1..=tokio::sync::Semaphore::MAX_PERMITS).contains(&capacity),
            "invalid memory queue capacity"
        );
        let (sender, receiver) = mpsc::channel(capacity);
        Ok((Self { sender }, receiver))
    }

    /// Returns as soon as the receiver's buffer accepts the message.
    pub fn try_publish(&self, message: &QueueMessage) -> anyhow::Result<()> {
        validate_message(message)?;
        let slot = self.sender.try_reserve().map_err(|error| match error {
            mpsc::error::TrySendError::Full(()) => anyhow::anyhow!("memory queue is full"),
            mpsc::error::TrySendError::Closed(()) => anyhow::anyhow!("memory queue is closed"),
        })?;
        slot.send(message.clone());
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bounded_buffer_rejects_overflow_and_closed_receiver() {
        let message = QueueMessage {
            message_id: "1".into(),
            topic: "test".into(),
            payload: vec![1],
        };
        assert!(MemoryQueue::bounded(0).is_err());
        assert!(MemoryQueue::bounded(usize::MAX).is_err());
        let (queue, mut receiver) = MemoryQueue::bounded(1).unwrap();
        assert!(queue.try_publish(&QueueMessage::default()).is_err());
        queue.try_publish(&message).unwrap();
        assert!(queue.try_publish(&message).is_err());
        assert_eq!(receiver.try_recv().unwrap(), message);
        drop(receiver);
        assert!(queue.try_publish(&message).is_err());
    }
}
