use std::collections::HashMap;
#[cfg(target_os = "android")]
use std::sync::{Mutex, MutexGuard, OnceLock};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum PickerState {
    Pending { generation: i64 },
    ActivityLost,
    Cancelled,
    Delivered,
}

#[derive(Default)]
pub(crate) struct ActivityOwner {
    active_generation: i64,
    pickers: HashMap<String, PickerState>,
}

impl ActivityOwner {
    pub(crate) fn lifecycle(&mut self, event: &str, generation: i64, changing: bool) {
        match event {
            "load" | "onResume" => {
                self.active_generation = self.active_generation.max(generation);
            }
            "onDestroy" if generation == self.active_generation => {
                let terminal = if changing {
                    PickerState::ActivityLost
                } else {
                    PickerState::Cancelled
                };
                for state in self.pickers.values_mut() {
                    if matches!(state, PickerState::Pending { .. }) {
                        *state = terminal;
                    }
                }
            }
            _ => {}
        }
    }

    pub(crate) fn begin_picker(&mut self, token: String, generation: i64) -> bool {
        if generation != self.active_generation || self.pickers.contains_key(&token) {
            return false;
        }
        self.pickers
            .insert(token, PickerState::Pending { generation });
        true
    }

    pub(crate) fn cancel_picker(&mut self, token: &str, generation: i64) {
        if matches!(
            self.pickers.get(token),
            Some(PickerState::Pending { generation: current }) if *current == generation
        ) {
            self.pickers
                .insert(token.to_owned(), PickerState::Cancelled);
        }
    }

    pub(crate) fn deliver_picker(&mut self, token: &str, generation: i64) -> bool {
        let accepted = generation == self.active_generation
            && matches!(
                self.pickers.get(token),
                Some(PickerState::Pending { generation: current }) if *current == generation
            );
        if accepted {
            self.pickers
                .insert(token.to_owned(), PickerState::Delivered);
        }
        accepted
    }

    pub(crate) fn claim_activity_lost(&mut self, generation: i64) -> Option<String> {
        self.active_generation = self.active_generation.max(generation);
        self.pickers.iter_mut().find_map(|(token, state)| {
            if *state == PickerState::ActivityLost {
                *state = PickerState::Cancelled;
                Some(token.clone())
            } else {
                None
            }
        })
    }
}

#[cfg(target_os = "android")]
pub(crate) fn lock_owner() -> MutexGuard<'static, ActivityOwner> {
    static OWNER: OnceLock<Mutex<ActivityOwner>> = OnceLock::new();
    OWNER
        .get_or_init(|| Mutex::new(ActivityOwner::default()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stale_generation_cannot_complete_current_picker() {
        let mut owner = ActivityOwner::default();
        owner.lifecycle("load", 1, false);
        assert!(owner.begin_picker("export".into(), 1));
        owner.lifecycle("onDestroy", 1, true);
        owner.lifecycle("load", 2, false);
        assert!(!owner.deliver_picker("export", 1));
        assert_eq!(owner.claim_activity_lost(2), Some("export".into()));
        assert_eq!(owner.claim_activity_lost(2), None);
    }

    #[test]
    fn picker_result_is_exactly_once() {
        let mut owner = ActivityOwner::default();
        owner.lifecycle("load", 7, false);
        assert!(owner.begin_picker("media".into(), 7));
        assert!(owner.deliver_picker("media", 7));
        assert!(!owner.deliver_picker("media", 7));
        assert!(!owner.begin_picker("media".into(), 7));
    }

    #[test]
    fn explicit_cancellation_is_terminal() {
        let mut owner = ActivityOwner::default();
        owner.lifecycle("load", 3, false);
        assert!(owner.begin_picker("cancel".into(), 3));
        owner.cancel_picker("cancel", 3);
        assert!(!owner.deliver_picker("cancel", 3));
    }
}
