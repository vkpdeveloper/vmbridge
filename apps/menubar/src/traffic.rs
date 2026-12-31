use std::collections::{HashMap, VecDeque};

use serde::Deserialize;

use crate::model::Traffic;

const REQUESTS: u64 = 500;
const EVENTS: usize = 300;
const FAILING_MS: i64 = 10 * 60_000;

#[derive(Debug, Default, Deserialize)]
#[serde(from = "Vec<Traffic>")]
pub struct Recent {
    activity: VecDeque<Traffic>,
    failures: HashMap<String, Failure>,
    requests: u64,
    last_id: u64,
}

#[derive(Debug, PartialEq)]
struct Failure {
    at: i64,
    reason: String,
    expires_after: u64,
}

impl From<Vec<Traffic>> for Recent {
    fn from(events: Vec<Traffic>) -> Self {
        let mut recent = Self::default();
        for event in events {
            recent.push(event);
        }
        recent
    }
}

impl Recent {
    pub fn for_vm<'a>(&'a self, vm: &'a str) -> impl Iterator<Item = &'a Traffic> {
        self.activity.iter().rev().filter(move |event| event.vm_id.as_deref() == Some(vm)).take(5)
    }

    pub fn failing(&self, device: &str, now: i64) -> Option<&str> {
        self.failures.get(device).filter(|failure| now - failure.at <= FAILING_MS).map(|failure| failure.reason.as_str())
    }

    pub fn same_failures(&self, other: &Self) -> bool {
        self.failures.len() == other.failures.len()
            && self.failures.iter().all(|(device, failure)| {
                other.failures.get(device).is_some_and(|other| failure.at == other.at && failure.reason == other.reason)
            })
    }

    pub fn affects_vm(&self, event: &Traffic, vm: &str) -> bool {
        event.vm_id.as_deref() == Some(vm) || (self.activity.len() == EVENTS && self.activity[0].vm_id.as_deref() == Some(vm))
    }

    pub fn push(&mut self, event: Traffic) -> bool {
        if event.id != 0 {
            if event.id <= self.last_id {
                return false;
            }
            self.last_id = event.id;
        }
        match event.kind.as_str() {
            "http" => {
                self.requests += 1;
                let before = self.failures.len();
                if self.requests > REQUESTS {
                    self.failures.retain(|_, failure| self.requests < failure.expires_after);
                }
                if let Some(device) = event.client_id {
                    if event.status.as_deref() == Some("error") {
                        let reason = event.reason.unwrap_or(event.operation);
                        self.failures.insert(device, Failure { at: event.at, reason, expires_after: self.requests + REQUESTS });
                        return true;
                    }
                    self.failures.remove(&device);
                }
                self.failures.len() != before
            }
            "provider" | "system" => {
                if self.activity.len() == EVENTS {
                    self.activity.pop_front();
                }
                self.activity.push_back(event);
                true
            }
            _ => false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(id: u64, kind: &str) -> Traffic {
        Traffic { id, kind: kind.into(), ..Default::default() }
    }

    fn failure(id: u64) -> Traffic {
        Traffic {
            client_id: Some("c1".into()),
            at: 1000,
            operation: "request".into(),
            status: Some("error".into()),
            reason: Some("expired".into()),
            ..event(id, "http")
        }
    }

    #[test]
    fn device_errors_expire_recover_and_do_not_reappear_on_stream_replay() {
        let mut log = Recent::from(vec![failure(1)]);
        assert_eq!(log.failing("c1", 2000), Some("expired"));
        assert_eq!(log.failing("c2", 2000), None);
        assert_eq!(log.failing("c1", 1001 + FAILING_MS), None);
        assert!(log.push(Traffic { status: Some("ok".into()), ..failure(2) }));
        assert!(!log.push(failure(1)));
        assert_eq!(log.failing("c1", 2000), None);
        assert!(log.push(Traffic { reason: None, ..failure(0) }));
        assert_eq!(log.failing("c1", 2000), Some("request"));
    }

    #[test]
    fn only_changes_in_visible_activity_or_failure_details_require_a_redraw() {
        let mut log = Recent::from(vec![event(1, "http"), failure(2)]);
        let mut newer = Recent::from(vec![failure(2)]);
        assert!(log.same_failures(&newer));
        newer.push(Traffic { reason: Some("offline".into()), ..failure(3) });
        assert!(!log.same_failures(&newer));
        log.push(Traffic { vm_id: Some("box".into()), ..event(3, "provider") });
        let unrelated = event(0, "system");
        for _ in 1..EVENTS {
            assert!(!log.affects_vm(&unrelated, "box"));
            log.push(unrelated.clone());
        }
        assert!(log.affects_vm(&unrelated, "box"));
        log.push(unrelated);
        assert_eq!(log.for_vm("box").count(), 0);
    }

    #[test]
    fn request_bursts_do_not_evict_vm_history_or_other_devices() {
        let mut log = Recent::from(vec![event(1, "system"), failure(2)]);
        for id in 3..1003 {
            assert!(!log.push(event(id, "rpc")));
        }
        for id in 1003..1003 + REQUESTS - 1 {
            assert!(!log.push(event(id, "http")));
        }
        assert_eq!(log.failing("c1", 2000), Some("expired"));
        assert!(log.push(event(2000, "http")));
        assert_eq!(log.failing("c1", 2000), None);
        assert_eq!(log.activity.front().unwrap().id, 1);
        for id in 2001..2001 + EVENTS as u64 {
            assert!(log.push(event(id, "provider")));
        }
        assert!(!log.push(event(2001, "provider")));
        assert_eq!(log.activity.len(), EVENTS);
        assert_eq!(log.activity.front().unwrap().id, 2001);
    }
}
