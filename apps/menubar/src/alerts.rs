//! What deserves attention: notifications for changes worth interrupting for, and the highlights at the top of the panel.

use std::collections::HashMap;

use crate::format::{clock, money, percent};
use crate::model::{Budget, BudgetLevel, Notice, Overview, SessionState, Vm, VmState};
use crate::traffic::Recent;

/// Finds what is new in each overview of one VM Bridge.
#[derive(Default)]
pub struct News {
    /// Each VM's problem that was told. A VM waiting for a machine fails again on every try, which is not news.
    told: HashMap<String, String>,
}

impl News {
    /// What changed, as notices. A VM's use its id as their tag, like VM Bridge's own, so clicking one opens the VM and a
    /// newer one replaces it. `explained` says whether VM Bridge itself just said what is wrong with a VM. Nothing in the
    /// first overview is news.
    pub fn since(&mut self, before: Option<&Overview>, after: &Overview, explained: impl Fn(&str) -> bool) -> Vec<Notice> {
        let mut notices = Vec::new();
        for vm in &after.vms {
            match problem(vm) {
                Some(problem) if self.told.get(&vm.id).is_some_and(|told| told == problem) => {}
                Some(problem) => {
                    self.told.insert(vm.id.clone(), problem.to_owned());
                    if before.is_some() && !explained(&vm.id) {
                        notices.push(Notice { tag: vm.id.clone(), title: format!("{} has a problem", vm.name), body: problem.to_owned() });
                    }
                }
                // Trying again. The problem is over once the VM is up or asleep.
                None if vm.state.settling() => {}
                None => drop(self.told.remove(&vm.id)),
            }
        }
        let Some(before) = before else { return Vec::new() };
        let mut candidates = after
            .vms
            .iter()
            .flat_map(|vm| vm.all_sessions())
            .filter(|session| {
                let state = session.activity.state;
                state.needs_you() || state == SessionState::Failed
            })
            .peekable();
        if let Some(first) = candidates.next() {
            let previous = before.vms.iter().flat_map(|vm| vm.all_sessions()).map(|session| (session.id, session.activity.state));
            let mut check = |session: crate::model::Session, old: Option<SessionState>| {
                let state = session.activity.state;
                if old == Some(state) {
                    return;
                }
                let what = match state {
                    SessionState::Approval => "needs approval",
                    SessionState::Input => "needs your input",
                    SessionState::Failed if old.is_some() => "failed",
                    _ => return,
                };
                let project = after.project(session.project_id).map_or(session.vm.name.as_str(), |project| project.title.as_str());
                notices.push(Notice { tag: session.vm.id.clone(), title: format!("{project} {what}"), body: session.title.to_owned() });
            };
            if candidates.peek().is_none() {
                let old = previous.filter(|(id, _)| *id == first.id).map(|(_, state)| state).last();
                check(first, old);
            } else {
                let by_id: HashMap<_, _> = previous.collect();
                for session in std::iter::once(first).chain(candidates) {
                    let old = by_id.get(session.id).copied();
                    check(session, old);
                }
            }
        }
        for provider in &after.providers {
            let old = before.providers.iter().find(|old| old.id == provider.id);
            if let Some(problem) = &provider.problem
                && old.is_none_or(|old| old.problem.as_ref() != Some(problem))
            {
                notices.push(Notice {
                    tag: provider.id.clone(),
                    title: format!("{} has a problem", provider.label),
                    body: problem.clone(),
                });
            }
        }
        if after.budget.level > before.budget.level
            && let Some(title) = budget_line(&after.budget)
        {
            notices.push(Notice { tag: "budget".into(), title, body: String::new() });
        }
        notices
    }
}

/// Why a VM failed, or what last went wrong on one that still runs.
fn problem(vm: &Vm) -> Option<&str> {
    vm.error.as_deref().filter(|_| vm.state == VmState::Error).or(vm.problem.as_deref())
}

fn budget_line(budget: &Budget) -> Option<String> {
    let monthly = budget.monthly_usd?;
    let limit = || money(monthly, false);
    match budget.level {
        BudgetLevel::Ok => None,
        BudgetLevel::Warning => Some(format!("{} of this month's {} budget is used", percent(budget.spent.amount / monthly), limit())),
        BudgetLevel::Over if budget.stop_at_limit => {
            Some(format!("This month's {} budget is used up. New VMs and wakes are paused", limit()))
        }
        BudgetLevel::Over => Some(format!("This month's {} budget is used up", limit())),
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Goes {
    Vm(String),
    Device(String),
    Provider(String),
    Agent(String),
    Settings,
    /// The dashboard's page that tests connections.
    Addresses,
}

/// A line at the top of the panel, for something that is still so.
#[derive(Debug, PartialEq, Eq)]
pub struct Highlight {
    pub key: String,
    pub text: String,
    pub bad: bool,
    pub goes: Goes,
}

pub fn count(overview: &Overview, log: &Recent, now: i64) -> usize {
    let mut count = 0;
    visit(overview, log, now, |_| count += 1);
    count
}

pub fn highlights(overview: &Overview, log: &Recent, now: i64) -> Vec<Highlight> {
    let mut lines = Vec::new();
    visit(overview, log, now, |build| lines.push(build()));
    lines
}

fn visit(overview: &Overview, log: &Recent, now: i64, mut emit: impl FnMut(&dyn Fn() -> Highlight)) {
    let line = |key: String, text: String, bad: bool, goes: Goes| Highlight { key, text, bad, goes };
    for vm in &overview.vms {
        for session in vm.all_sessions().filter(|session| session.activity.state.needs_you()) {
            emit(&|| {
                let needs = if session.activity.state == SessionState::Approval { "Needs approval" } else { "Needs your input" };
                line(format!("highlight-session-{}", session.id), format!("{needs}: {}", session.title), false, Goes::Vm(vm.id.clone()))
            });
        }
        if let Some(problem) = problem(vm) {
            emit(&|| line(format!("highlight-vm-{}", vm.id), format!("{}: {problem}", vm.name), true, Goes::Vm(vm.id.clone())));
        }
    }
    if let Some(trouble) = overview.connect_trouble {
        emit(&|| {
            let since = clock(trouble.since, now);
            let text = format!("T3 Code reached VM Bridge {} times since {since} but could not connect", trouble.reads);
            line("highlight-addresses".into(), text, false, Goes::Addresses)
        });
    }
    if overview.budget.level != BudgetLevel::Ok && overview.budget.monthly_usd.is_some() {
        emit(&|| {
            line(
                "highlight-budget".into(),
                budget_line(&overview.budget).unwrap(),
                overview.budget.level == BudgetLevel::Over,
                Goes::Settings,
            )
        });
    }
    for provider in &overview.providers {
        if let Some(problem) = &provider.problem {
            emit(&|| {
                line(
                    format!("highlight-provider-{}", provider.id),
                    format!("{}: {problem}", provider.label),
                    true,
                    Goes::Provider(provider.id.clone()),
                )
            });
        }
    }
    for profile in overview.agents.iter().filter(|profile| profile.in_use && profile.error.is_some()) {
        emit(&|| {
            line(
                format!("highlight-agent-{}", profile.id),
                format!("{} needs a new sign-in", profile.name),
                true,
                Goes::Agent(profile.id.clone()),
            )
        });
    }
    for device in &overview.clients {
        if let Some(reason) = log.failing(&device.id, now) {
            emit(&|| {
                line(
                    format!("highlight-device-{}", device.id),
                    format!("{}'s requests are failing: {reason}", device.name),
                    false,
                    Goes::Device(device.id.clone()),
                )
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn overview(value: serde_json::Value) -> Overview {
        serde_json::from_value(value).unwrap()
    }

    fn session(state: &str) -> Overview {
        overview(json!({
            "projects": [{ "id": "p1", "title": "atlas" }],
            "vms": [{ "id": "vm1", "name": "fern", "state": "busy", "sessions": [
                { "threadId": "t1", "title": "Fix the login page", "projectId": "p1", "activity": { "state": state, "since": 1 } }
            ] }]
        }))
    }

    fn titles(before: &Overview, after: &Overview) -> Vec<String> {
        let mut news = News::default();
        assert!(news.since(None, before, |_| false).is_empty(), "the first overview is not news");
        news.since(Some(before), after, |_| false).into_iter().map(|notice| notice.title).collect()
    }

    #[test]
    fn a_session_that_stops_for_you_is_news_once() {
        assert_eq!(titles(&session("working"), &session("approval")), ["atlas needs approval"]);
        assert_eq!(titles(&session("approval"), &session("approval")), [""; 0]);
        assert_eq!(titles(&session("approval"), &session("input")), ["atlas needs your input"]);
        assert_eq!(titles(&session("working"), &session("done")), [""; 0]);
    }

    #[test]
    fn a_failure_is_news_only_when_it_happens() {
        assert_eq!(titles(&session("working"), &session("failed")), ["atlas failed"]);
        assert_eq!(titles(&Overview::default(), &session("failed")), [""; 0]);
    }

    fn vm(state: &str, error: Option<&str>) -> Overview {
        overview(json!({ "vms": [{ "id": "vm1", "name": "fern", "state": state, "error": error }] }))
    }

    #[test]
    fn a_vm_waiting_for_a_machine_is_news_once_however_often_it_is_tried() {
        let mut news = News::default();
        let (starting, failed) = (vm("starting", None), vm("error", Some("No room")));
        news.since(None, &starting, |_| false);
        assert_eq!(news.since(Some(&starting), &failed, |_| false)[0].tag, "vm1");
        assert!(news.since(Some(&failed), &starting, |_| false).is_empty());
        assert!(news.since(Some(&starting), &failed, |_| false).is_empty());
        // Up again, a later failure is another one.
        let up = vm("ready", None);
        news.since(Some(&starting), &up, |_| false);
        assert_eq!(news.since(Some(&up), &failed, |_| false).len(), 1);
    }

    #[test]
    fn a_problem_vm_bridge_explained_is_not_told_twice_but_an_approval_is_told() {
        let mut news = News::default();
        assert!(news.since(Some(&vm("starting", None)), &vm("error", Some("No room")), |id| id == "vm1").is_empty());
        assert_eq!(news.since(Some(&session("working")), &session("approval"), |_| true).len(), 1);
    }

    #[test]
    fn a_budget_level_is_news_when_it_is_reached() {
        let budget = |amount: f64, level: &str| {
            overview(json!({ "budget": { "monthlyUsd": 50, "stopAtLimit": true, "spent": { "amount": amount }, "level": level } }))
        };
        assert_eq!(titles(&budget(30.0, "ok"), &budget(41.0, "warning")), ["82% of this month's $50.00 budget is used"]);
        assert_eq!(
            titles(&budget(41.0, "warning"), &budget(51.0, "over")),
            ["This month's $50.00 budget is used up. New VMs and wakes are paused"]
        );
        assert_eq!(titles(&budget(51.0, "over"), &budget(0.0, "ok")), [""; 0]);
    }

    #[test]
    fn t3_failing_to_connect_leads_to_the_page_that_tests_it() {
        let overview = overview(json!({ "connectTrouble": { "since": 0, "reads": 6 } }));
        let [line] = highlights(&overview, &Recent::default(), 60_000).try_into().unwrap();
        assert!(line.text.starts_with("T3 Code reached VM Bridge 6 times since "), "{}", line.text);
        assert_eq!(line.goes, Goes::Addresses);
    }
}
