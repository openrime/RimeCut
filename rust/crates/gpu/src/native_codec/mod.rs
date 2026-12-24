//! Native GPU ownership, bounded slot lifecycle, and Android interop.

mod interop_probe;

#[cfg(not(target_arch = "wasm32"))]
mod frame_ring;
#[cfg(not(target_arch = "wasm32"))]
pub use frame_ring::NativeFrameRing;

#[cfg(target_os = "windows")]
mod windows;
#[cfg(target_os = "windows")]
pub use windows::{WindowsExportFence, WindowsOn12Device};

pub use interop_probe::{
    AndroidAhbDescriptor, AndroidAhbFormat, AndroidAhbUsage, AndroidInteropError,
    AndroidInteropProbe, AndroidInteropProbeInput, AndroidInteropUnsupportedReason,
    MIN_ANDROID_API_LEVEL, validate_android_interop_probe,
};

#[cfg(all(feature = "android-interop", target_os = "android"))]
mod android;

#[cfg(all(feature = "android-interop", target_os = "android"))]
pub use android::{
    AndroidHardwareBuffer, AndroidImageAccess, AndroidImageOwnership, AndroidImportedImage,
    AndroidInteropCounters, AndroidSynchronizationCounters, android_interop_counters,
    android_synchronization_counters, create_android_interop_gpu_context,
    validate_android_interop_gpu_context,
};

use std::cell::Cell;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use thiserror::Error;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct GpuGeneration(u64);

impl GpuGeneration {
    pub const fn new(value: u64) -> Self {
        Self(value)
    }

    pub const fn get(self) -> u64 {
        self.0
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct SlotId(u32);

impl SlotId {
    pub const fn get(self) -> u32 {
        self.0
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct LeaseId(u64);

impl LeaseId {
    pub const fn get(self) -> u64 {
        self.0
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct FenceId(u64);

impl FenceId {
    pub const fn new(value: u64) -> Self {
        Self(value)
    }

    pub const fn get(self) -> u64 {
        self.0
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SlotState {
    Available,
    Acquired,
    ProducerPending,
    Ready,
    ConsumerOwned,
    Retiring,
    Quarantined,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FenceObservation {
    Signaled,
    TimedOut,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RetirementReason {
    Seek,
    Replaced,
    SessionClosed,
    TerminalFailure,
    FenceTimeout,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SlotPoolLimits {
    pub capacity: usize,
    pub bytes_per_slot: u64,
    pub max_total_bytes: u64,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct NativeGpuCounters {
    pub available: usize,
    pub acquired: usize,
    pub producer_pending: usize,
    pub ready: usize,
    pub consumer_owned: usize,
    pub retiring: usize,
    pub quarantined: usize,
    pub outstanding: usize,
    pub snapshot_references: usize,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct GlobalLockInstrumentation {
    pub blocking_phase_checks: u64,
    pub lock_order_violations: u64,
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum NativeGpuError {
    #[error("{capability} is not supported on platform {platform}")]
    PlatformUnsupported {
        platform: &'static str,
        capability: &'static str,
    },
    #[error("slot pool capacity must be greater than zero")]
    InvalidCapacity,
    #[error("slot pool size calculation overflowed")]
    SizeOverflow,
    #[error("slot pool requires {required} bytes but budget is {budget} bytes")]
    BudgetExceeded { required: u64, budget: u64 },
    #[error("all native GPU slots are in use")]
    SlotExhausted,
    #[error("slot {slot:?} does not exist")]
    UnknownSlot { slot: SlotId },
    #[error("slot {slot:?} belongs to another generation")]
    StaleGeneration { slot: SlotId },
    #[error("slot {slot:?} lease is stale or was already released")]
    StaleLease { slot: SlotId },
    #[error("slot {slot:?} fence does not match the active producer fence")]
    FenceMismatch { slot: SlotId },
    #[error("cannot perform {action} while slot {slot:?} is {state:?}")]
    InvalidTransition {
        slot: SlotId,
        state: SlotState,
        action: &'static str,
    },
    #[error("native GPU slot state lock is poisoned")]
    StatePoisoned,
    #[error("global GPU/compositor lock is poisoned")]
    GlobalLockPoisoned,
    #[error(
        "blocking phase {phase} started while the current thread held the global GPU/compositor lock"
    )]
    GlobalLockHeld { phase: &'static str },
}

thread_local! {
    static GLOBAL_GPU_LOCK_DEPTH: Cell<u32> = const { Cell::new(0) };
}

#[derive(Clone, Default)]
pub struct InstrumentedGlobalGpuLock {
    mutex: Arc<Mutex<()>>,
    blocking_phase_checks: Arc<AtomicU64>,
    lock_order_violations: Arc<AtomicU64>,
}

impl InstrumentedGlobalGpuLock {
    pub fn lock(&self) -> Result<InstrumentedGlobalGpuLockGuard<'_>, NativeGpuError> {
        let guard = self
            .mutex
            .lock()
            .map_err(|_| NativeGpuError::GlobalLockPoisoned)?;
        GLOBAL_GPU_LOCK_DEPTH.with(|depth| depth.set(depth.get().saturating_add(1)));
        Ok(InstrumentedGlobalGpuLockGuard { guard: Some(guard) })
    }

    pub fn assert_blocking_allowed(&self, phase: &'static str) -> Result<(), NativeGpuError> {
        self.blocking_phase_checks.fetch_add(1, Ordering::Relaxed);
        let held = GLOBAL_GPU_LOCK_DEPTH.with(|depth| depth.get() > 0);
        if held {
            self.lock_order_violations.fetch_add(1, Ordering::Relaxed);
            return Err(NativeGpuError::GlobalLockHeld { phase });
        }
        Ok(())
    }

    pub fn instrumentation(&self) -> GlobalLockInstrumentation {
        GlobalLockInstrumentation {
            blocking_phase_checks: self.blocking_phase_checks.load(Ordering::Relaxed),
            lock_order_violations: self.lock_order_violations.load(Ordering::Relaxed),
        }
    }
}

pub struct InstrumentedGlobalGpuLockGuard<'a> {
    guard: Option<MutexGuard<'a, ()>>,
}

impl Drop for InstrumentedGlobalGpuLockGuard<'_> {
    fn drop(&mut self) {
        self.guard.take();
        GLOBAL_GPU_LOCK_DEPTH.with(|depth| depth.set(depth.get().saturating_sub(1)));
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SlotLease {
    slot: SlotId,
    generation: GpuGeneration,
    lease: LeaseId,
}

impl SlotLease {
    pub const fn slot_id(&self) -> SlotId {
        self.slot
    }

    pub const fn generation(&self) -> GpuGeneration {
        self.generation
    }

    pub const fn lease_id(&self) -> LeaseId {
        self.lease
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReadySlot {
    lease: SlotLease,
}

impl ReadySlot {
    pub const fn slot_id(&self) -> SlotId {
        self.lease.slot
    }

    pub const fn generation(&self) -> GpuGeneration {
        self.lease.generation
    }

    pub const fn lease_id(&self) -> LeaseId {
        self.lease.lease
    }
}

pub struct NativeTextureSnapshot {
    inner: Arc<Mutex<PoolInner>>,
    slot: SlotId,
    generation: GpuGeneration,
    lease: LeaseId,
}

impl NativeTextureSnapshot {
    pub const fn slot_id(&self) -> SlotId {
        self.slot
    }

    pub const fn generation(&self) -> GpuGeneration {
        self.generation
    }

    pub const fn lease_id(&self) -> LeaseId {
        self.lease
    }
}

impl std::fmt::Debug for NativeTextureSnapshot {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("NativeTextureSnapshot")
            .field("slot", &self.slot)
            .field("generation", &self.generation)
            .field("lease", &self.lease)
            .finish_non_exhaustive()
    }
}

impl Drop for NativeTextureSnapshot {
    fn drop(&mut self) {
        let Ok(mut inner) = self.inner.lock() else {
            return;
        };
        let Some(record) = inner.slots.get_mut(self.slot.0 as usize) else {
            return;
        };
        if record.generation != Some(self.generation) || record.lease != Some(self.lease) {
            return;
        }
        record.snapshot_references = record.snapshot_references.saturating_sub(1);
        if record.snapshot_references != 0 {
            return;
        }
        if record.retire_requested {
            if record.fence_signaled {
                record.reset_available();
            }
        } else if record.state == SlotState::ConsumerOwned {
            record.state = SlotState::Ready;
        }
    }
}

#[derive(Clone)]
pub struct SlotPool {
    inner: Arc<Mutex<PoolInner>>,
}

impl SlotPool {
    pub fn new(limits: SlotPoolLimits) -> Result<Self, NativeGpuError> {
        if limits.capacity == 0 || limits.capacity > u32::MAX as usize {
            return Err(NativeGpuError::InvalidCapacity);
        }
        let capacity = u64::try_from(limits.capacity).map_err(|_| NativeGpuError::SizeOverflow)?;
        let required = capacity
            .checked_mul(limits.bytes_per_slot)
            .ok_or(NativeGpuError::SizeOverflow)?;
        if required > limits.max_total_bytes {
            return Err(NativeGpuError::BudgetExceeded {
                required,
                budget: limits.max_total_bytes,
            });
        }
        let slots = (0..limits.capacity)
            .map(|_| SlotRecord::default())
            .collect();
        Ok(Self {
            inner: Arc::new(Mutex::new(PoolInner {
                slots,
                next_lease: 1,
                limits,
            })),
        })
    }

    pub fn limits(&self) -> Result<SlotPoolLimits, NativeGpuError> {
        Ok(self.lock()?.limits)
    }

    pub fn acquire(&self, generation: GpuGeneration) -> Result<SlotLease, NativeGpuError> {
        let mut inner = self.lock()?;
        let lease = LeaseId(inner.next_lease);
        inner.next_lease = inner.next_lease.wrapping_add(1).max(1);
        let Some((slot_index, record)) = inner
            .slots
            .iter_mut()
            .enumerate()
            .find(|(_, record)| record.state == SlotState::Available)
        else {
            return Err(NativeGpuError::SlotExhausted);
        };
        let slot = SlotId(slot_index as u32);
        record.state = SlotState::Acquired;
        record.generation = Some(generation);
        record.lease = Some(lease);
        record.fence = None;
        record.fence_signaled = false;
        record.retire_requested = false;
        record.retirement_reason = None;
        record.snapshot_references = 0;
        Ok(SlotLease {
            slot,
            generation,
            lease,
        })
    }

    pub fn mark_producer_pending(
        &self,
        lease: &SlotLease,
        fence: FenceId,
    ) -> Result<(), NativeGpuError> {
        let mut inner = self.lock()?;
        let record = validate_lease_mut(&mut inner, lease)?;
        require_state(
            record,
            lease.slot,
            SlotState::Acquired,
            "mark producer pending",
        )?;
        record.state = SlotState::ProducerPending;
        record.fence = Some(fence);
        record.fence_signaled = false;
        Ok(())
    }

    pub fn release_acquired(&self, lease: &SlotLease) -> Result<(), NativeGpuError> {
        let mut inner = self.lock()?;
        let record = validate_lease_mut(&mut inner, lease)?;
        require_state(
            record,
            lease.slot,
            SlotState::Acquired,
            "release acquired slot",
        )?;
        record.reset_available();
        Ok(())
    }

    pub fn observe_fence(
        &self,
        lease: &SlotLease,
        fence: FenceId,
        observation: FenceObservation,
    ) -> Result<Option<ReadySlot>, NativeGpuError> {
        let mut inner = self.lock()?;
        let record = validate_lease_mut(&mut inner, lease)?;
        if record.fence != Some(fence) {
            return Err(NativeGpuError::FenceMismatch { slot: lease.slot });
        }
        match (record.state, observation) {
            (SlotState::ProducerPending, FenceObservation::Signaled) => {
                record.fence_signaled = true;
                record.state = SlotState::Ready;
                Ok(Some(ReadySlot {
                    lease: lease.clone(),
                }))
            }
            (SlotState::ProducerPending | SlotState::Retiring, FenceObservation::TimedOut) => {
                record.state = SlotState::Quarantined;
                record.retire_requested = true;
                record.retirement_reason = Some(RetirementReason::FenceTimeout);
                Ok(None)
            }
            (SlotState::Retiring, FenceObservation::Signaled) => {
                record.fence_signaled = true;
                if record.snapshot_references == 0 {
                    record.reset_available();
                }
                Ok(None)
            }
            (state, _) => Err(NativeGpuError::InvalidTransition {
                slot: lease.slot,
                state,
                action: "observe fence",
            }),
        }
    }

    pub fn mark_ready(&self, lease: &SlotLease) -> Result<ReadySlot, NativeGpuError> {
        let fence = {
            let mut inner = self.lock()?;
            let record = validate_lease_mut(&mut inner, lease)?;
            record.fence.ok_or(NativeGpuError::InvalidTransition {
                slot: lease.slot,
                state: record.state,
                action: "mark ready without a producer fence",
            })?
        };
        match self.observe_fence(lease, fence, FenceObservation::Signaled)? {
            Some(ready) => Ok(ready),
            None => Err(NativeGpuError::InvalidTransition {
                slot: lease.slot,
                state: SlotState::Retiring,
                action: "mark ready",
            }),
        }
    }

    pub fn snapshot(&self, ready: &ReadySlot) -> Result<NativeTextureSnapshot, NativeGpuError> {
        let mut inner = self.lock()?;
        let record = validate_lease_mut(&mut inner, &ready.lease)?;
        if record.state != SlotState::Ready && record.state != SlotState::ConsumerOwned {
            return Err(NativeGpuError::InvalidTransition {
                slot: ready.lease.slot,
                state: record.state,
                action: "create texture snapshot",
            });
        }
        record.snapshot_references = record
            .snapshot_references
            .checked_add(1)
            .ok_or(NativeGpuError::SizeOverflow)?;
        record.state = SlotState::ConsumerOwned;
        Ok(NativeTextureSnapshot {
            inner: Arc::clone(&self.inner),
            slot: ready.lease.slot,
            generation: ready.lease.generation,
            lease: ready.lease.lease,
        })
    }

    pub fn release_ready(&self, ready: &ReadySlot) -> Result<(), NativeGpuError> {
        let mut inner = self.lock()?;
        let record = validate_lease_mut(&mut inner, &ready.lease)?;
        require_state(
            record,
            ready.lease.slot,
            SlotState::Ready,
            "release ready slot",
        )?;
        record.reset_available();
        Ok(())
    }

    /// Retires one published slot without affecting other frames in the same
    /// decode generation. The slot becomes available when its last immutable
    /// snapshot is dropped.
    pub fn retire_ready(
        &self,
        ready: &ReadySlot,
        reason: RetirementReason,
    ) -> Result<(), NativeGpuError> {
        let mut inner = self.lock()?;
        let record = validate_lease_mut(&mut inner, &ready.lease)?;
        record.retire_requested = true;
        record.retirement_reason = Some(reason);
        match record.state {
            SlotState::Ready => record.reset_available(),
            SlotState::ConsumerOwned => {
                record.state = SlotState::Retiring;
                if record.snapshot_references == 0 {
                    record.reset_available();
                }
            }
            SlotState::Retiring => {}
            state => {
                return Err(NativeGpuError::InvalidTransition {
                    slot: ready.lease.slot,
                    state,
                    action: "retire ready slot",
                });
            }
        }
        Ok(())
    }

    pub fn retire_generation(
        &self,
        generation: GpuGeneration,
        reason: RetirementReason,
    ) -> Result<usize, NativeGpuError> {
        let mut inner = self.lock()?;
        let mut affected = 0;
        for record in &mut inner.slots {
            if record.generation != Some(generation) {
                continue;
            }
            affected += 1;
            record.retire_requested = true;
            record.retirement_reason = Some(reason);
            match record.state {
                SlotState::Acquired | SlotState::Ready => record.reset_available(),
                SlotState::ProducerPending | SlotState::ConsumerOwned => {
                    record.state = SlotState::Retiring;
                }
                SlotState::Retiring | SlotState::Quarantined => {}
                SlotState::Available => record.reset_available(),
            }
        }
        Ok(affected)
    }

    pub fn quarantine(
        &self,
        lease: &SlotLease,
        reason: RetirementReason,
    ) -> Result<(), NativeGpuError> {
        let mut inner = self.lock()?;
        let record = validate_lease_mut(&mut inner, lease)?;
        if record.snapshot_references > 0 {
            return Err(NativeGpuError::InvalidTransition {
                slot: lease.slot,
                state: record.state,
                action: "quarantine a consumer-owned slot",
            });
        }
        record.state = SlotState::Quarantined;
        record.retire_requested = true;
        record.retirement_reason = Some(reason);
        Ok(())
    }

    pub fn release_quarantined(
        &self,
        slot: SlotId,
        generation: GpuGeneration,
    ) -> Result<(), NativeGpuError> {
        let mut inner = self.lock()?;
        let record = slot_mut(&mut inner, slot)?;
        if record.generation != Some(generation) {
            return Err(NativeGpuError::StaleGeneration { slot });
        }
        require_state(record, slot, SlotState::Quarantined, "release quarantine")?;
        record.reset_available();
        Ok(())
    }

    pub fn state(&self, slot: SlotId) -> Result<SlotState, NativeGpuError> {
        let inner = self.lock()?;
        let record = inner
            .slots
            .get(slot.0 as usize)
            .ok_or(NativeGpuError::UnknownSlot { slot })?;
        Ok(record.state)
    }

    pub fn counters(&self) -> Result<NativeGpuCounters, NativeGpuError> {
        let inner = self.lock()?;
        let mut counters = NativeGpuCounters::default();
        for record in &inner.slots {
            match record.state {
                SlotState::Available => counters.available += 1,
                SlotState::Acquired => counters.acquired += 1,
                SlotState::ProducerPending => counters.producer_pending += 1,
                SlotState::Ready => counters.ready += 1,
                SlotState::ConsumerOwned => counters.consumer_owned += 1,
                SlotState::Retiring => counters.retiring += 1,
                SlotState::Quarantined => counters.quarantined += 1,
            }
            counters.snapshot_references += record.snapshot_references;
        }
        counters.outstanding = inner.slots.len().saturating_sub(counters.available);
        Ok(counters)
    }

    fn lock(&self) -> Result<MutexGuard<'_, PoolInner>, NativeGpuError> {
        self.inner.lock().map_err(|_| NativeGpuError::StatePoisoned)
    }
}

struct PoolInner {
    slots: Vec<SlotRecord>,
    next_lease: u64,
    limits: SlotPoolLimits,
}

struct SlotRecord {
    state: SlotState,
    generation: Option<GpuGeneration>,
    lease: Option<LeaseId>,
    fence: Option<FenceId>,
    fence_signaled: bool,
    retire_requested: bool,
    retirement_reason: Option<RetirementReason>,
    snapshot_references: usize,
}

impl Default for SlotRecord {
    fn default() -> Self {
        Self {
            state: SlotState::Available,
            generation: None,
            lease: None,
            fence: None,
            fence_signaled: false,
            retire_requested: false,
            retirement_reason: None,
            snapshot_references: 0,
        }
    }
}

impl SlotRecord {
    fn reset_available(&mut self) {
        *self = Self::default();
    }
}

fn slot_mut(inner: &mut PoolInner, slot: SlotId) -> Result<&mut SlotRecord, NativeGpuError> {
    inner
        .slots
        .get_mut(slot.0 as usize)
        .ok_or(NativeGpuError::UnknownSlot { slot })
}

fn validate_lease_mut<'a>(
    inner: &'a mut PoolInner,
    lease: &SlotLease,
) -> Result<&'a mut SlotRecord, NativeGpuError> {
    let record = slot_mut(inner, lease.slot)?;
    if record.generation != Some(lease.generation) {
        return Err(NativeGpuError::StaleGeneration { slot: lease.slot });
    }
    if record.lease != Some(lease.lease) {
        return Err(NativeGpuError::StaleLease { slot: lease.slot });
    }
    Ok(record)
}

fn require_state(
    record: &SlotRecord,
    slot: SlotId,
    expected: SlotState,
    action: &'static str,
) -> Result<(), NativeGpuError> {
    if record.state == expected {
        return Ok(());
    }
    Err(NativeGpuError::InvalidTransition {
        slot,
        state: record.state,
        action,
    })
}

#[cfg(all(feature = "android-interop", not(target_os = "android")))]
pub fn probe_android_interop() -> Result<(), AndroidInteropError> {
    Err(AndroidInteropError::Runtime {
        reason: AndroidInteropUnsupportedReason::VulkanBackendUnavailable,
        detail: format!(
            "Android native GPU interop is unavailable on {}",
            std::env::consts::OS
        ),
    })
}

#[cfg(all(feature = "android-interop", not(target_os = "android")))]
pub fn platform_android_interop_error() -> NativeGpuError {
    NativeGpuError::PlatformUnsupported {
        platform: std::env::consts::OS,
        capability: "Android native GPU interop",
    }
}
