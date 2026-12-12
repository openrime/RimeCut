use std::num::NonZeroUsize;

/// Fixed-capacity MPMC resource handoff. Cells are allocated once; push/pop
/// use the ring's atomic sequence numbers, without a per-frame mutex or wait.
/// T owns its resource lease, so rejecting/dropping an entry retains ordinary
/// RAII retirement. This moves descriptors, never frame pixels.
pub struct NativeFrameRing<T> {
    ring: crossbeam_queue::ArrayQueue<T>,
}

impl<T> NativeFrameRing<T> {
    pub fn new(capacity: NonZeroUsize) -> Self {
        Self { ring: crossbeam_queue::ArrayQueue::new(capacity.get()) }
    }
    pub fn try_push(&self, value: T) -> Result<(), T> { self.ring.push(value) }
    pub fn try_pop(&self) -> Option<T> { self.ring.pop() }
    pub fn len(&self) -> usize { self.ring.len() }
    pub fn capacity(&self) -> usize { self.ring.capacity() }
    pub fn is_empty(&self) -> bool { self.ring.is_empty() }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, atomic::{AtomicUsize, Ordering}};

    #[test]
    fn full_ring_returns_owned_lease_without_overwriting() {
        struct Lease(Arc<AtomicUsize>);
        impl Drop for Lease { fn drop(&mut self) { self.0.fetch_add(1, Ordering::SeqCst); } }
        let retired = Arc::new(AtomicUsize::new(0));
        let ring = NativeFrameRing::new(NonZeroUsize::MIN.saturating_add(1));
        assert!(ring.try_push(Lease(retired.clone())).is_ok());
        assert!(ring.try_push(Lease(retired.clone())).is_ok());
        let refused = ring.try_push(Lease(retired.clone())).err().expect("full");
        assert_eq!(ring.len(), 2);
        assert_eq!(retired.load(Ordering::SeqCst), 0);
        drop(refused);
        drop(ring.try_pop());
        drop(ring);
        assert_eq!(retired.load(Ordering::SeqCst), 3);
    }

    #[test]
    fn concurrent_producers_wrap_without_lost_or_replayed_entries() {
        const COUNT: usize = 4096;
        let ring = Arc::new(NativeFrameRing::new(NonZeroUsize::MIN.saturating_add(6)));
        std::thread::scope(|scope| {
            for producer in 0..4 {
                let ring = ring.clone();
                scope.spawn(move || {
                    for sequence in 0..COUNT {
                        let mut value = producer * COUNT + sequence;
                        loop { match ring.try_push(value) { Ok(()) => break, Err(returned) => { value = returned; std::thread::yield_now(); } } }
                    }
                });
            }
            let mut seen = vec![false; 4 * COUNT];
            for _ in 0..4 * COUNT {
                let value = loop { if let Some(value) = ring.try_pop() { break value; } std::thread::yield_now(); };
                assert!(!seen[value], "duplicate ring entry");
                seen[value] = true;
            }
            assert!(seen.into_iter().all(|value| value));
        });
        assert!(ring.is_empty());
    }
}
