use std::borrow::Cow;

use rune::{Cursor, El, Tx, col, row};
use rune_kit::ScrollBar;
use serde_json::json;

use super::icons;
use super::kit::{self, BODY, Look, MONO, SMALL, STRONG, TITLE, button, glyph, say};
use super::moves;
use super::{Lists, sessions};
use crate::format::{ago, count, gigabytes, lasted, list as listed};
use crate::model::{CapySandbox, CapyState, Gpu, Overview, Project, Stats, Vm, VmState};
use crate::state::{Act, Call, Confirm, Machine, Menu, State};

pub fn create(provider: &str) -> Call {
    Call::post("/vms", json!({ "provider": provider })).done("VM created")
}

#[derive(Clone, Copy, Hash)]
pub(super) enum NewVm<'a> {
    Disabled,
    Default(&'a str),
    ChooseProvider,
}

impl<'a> NewVm<'a> {
    pub fn available(state: &State, overview: &'a Overview) -> Self {
        if state.busy() || overview.providers.iter().all(|p| p.setup.state == "building") {
            Self::Disabled
        } else if overview.providers.len() > 1 {
            Self::ChooseProvider
        } else {
            Self::Default(&overview.providers[0].id)
        }
    }

    pub fn button(self, state: &State) -> El {
        let provider = match self {
            Self::Default(id) => Some(id.to_owned()),
            _ => None,
        };
        let button = kit::toolbar_button(
            "new-vm",
            &icons::ADD,
            "New VM",
            state.on_server(move |s| {
                let Some(data) = s.overview() else { return };
                match (provider.as_deref(), NewVm::available(s, data)) {
                    (None, NewVm::ChooseProvider) => s.menu = Some(Menu::NewVm),
                    (Some(id), NewVm::Default(current)) if id == current => s.call(create(id)),
                    _ => {}
                }
            }),
        );
        match self {
            Self::Disabled => button.disabled(true).opacity(0.45),
            _ => button,
        }
    }
}

pub(super) fn list(state: &State, overview: &Overview, lists: &mut Lists) -> El {
    enum Entry {
        Vm(usize),
        Capy(usize),
    }
    let mut rows: Vec<_> =
        overview.vms.iter().enumerate().map(|(i, vm)| (rank(vm), std::cmp::Reverse(vm.last_activity_at), Entry::Vm(i))).collect();
    rows.extend(
        overview
            .sandboxes()
            .iter()
            .enumerate()
            .map(|(i, s)| (if s.state == CapyState::Running { 1 } else { 4 }, std::cmp::Reverse(None), Entry::Capy(i))),
    );
    if rows.is_empty() {
        return kit::empty("No VMs yet", Some("They appear when work starts."));
    }
    rows.sort_by_key(|(priority, last, _)| (*priority, *last));
    let now = lists.now;
    lists.rows(
        state,
        rows,
        2.0,
        |state, (_, _, entry)| {
            let data = state.overview().unwrap();
            match *entry {
                Entry::Vm(i) => rune::TextStr::from_args(format_args!("unit-{}", data.vms[i].id)),
                Entry::Capy(i) => rune::TextStr::from_args(format_args!("unit-capy:{}", data.sandboxes()[i].id)),
            }
        },
        move |state, (_, _, entry)| {
            let data = state.overview().unwrap();
            match *entry {
                Entry::Vm(i) => card(state, data, &data.vms[i], now),
                Entry::Capy(i) => capy_card(state, &data.sandboxes()[i]),
            }
        },
    )
}

const INSET: f32 = 12.0;
const LOGO: f32 = super::logos::PROVIDER_SIZE;
const ROW_GAP: f32 = 11.0;

fn disclosure(state: &State, key: String, id: String, label: String, expanded: bool) -> El {
    let visit = state.visit();
    let head = row()
        .key(key)
        .role("button")
        .label(&label)
        .expanded(expanded)
        .instant_changes()
        .instant_entrances()
        .help(label)
        .px(INSET)
        .py(11.0)
        .items_center()
        .gap(ROW_GAP)
        .radius(13.0)
        .focusable(true)
        .focus_ring(2.0, -2.0, kit::primary())
        .cursor(Cursor::Pointer)
        .on_press(move |s: &mut State, tx: &mut Tx| {
            if s.visit() != visit {
                return;
            }
            tx.motion_curve(moves::ease());
            s.expanded = (!expanded).then(|| id.clone());
            let row = format!("unit-{id}");
            if expanded {
                tx.keep_on_screen(row);
            } else {
                tx.scroll_into_view(row);
            }
        });
    if expanded { head } else { head.hover_fill(kit::muted()) }
}

fn unit(id: &str, header: El, error: Option<&str>, body: Option<El>) -> El {
    let mut item = col()
        .key(format!("unit-{id}"))
        .fold_glide(rune::Spring::new(0.19, 0.0))
        .radius(14.0)
        .continuous_corners()
        .clip_rounded(14.0)
        .frame_motion(moves::ease())
        .child(header);
    if let Some(error) = error {
        item = item.child(say(error, SMALL, kit::destructive()).px(INSET).pb(10.0).max_lines(2).help(error));
    }
    if let Some(body) = body {
        let content = col().key(format!("expanded-{id}")).px(INSET).pb(INSET).gap(10.0).child(divider()).child(body);
        item = item.fill(kit::muted()).child(moves::disclosure(content));
    }
    item
}

fn divider() -> El {
    rune::el().h(1.0).fill(kit::line())
}

fn meta(title: El, subtitle: &str) -> El {
    col().min_w(0.0).grow(1.0).gap(3.0).child(title).child(say(subtitle, SMALL, kit::muted_text()).truncate())
}

fn capy_card(state: &State, vm: &CapySandbox) -> El {
    let status = match vm.state {
        CapyState::Running => "Running",
        CapyState::Asleep => "Asleep",
        CapyState::Deleting => "Deleting",
    };
    let key = format!("capy-{}", vm.id);
    let id = format!("capy:{}", vm.id);
    let expanded = state.expanded.as_deref() == Some(&id);
    let provider = if vm.provider_label.is_empty() { &vm.provider } else { &vm.provider_label };
    let mut label = format!("{} · {provider} · {} · {status} · Managed by Capy", vm.name, vm.size_label);
    if let Some(dock) = &vm.dock {
        label.push_str(&format!(" · {dock}"));
    }
    let title = say(&vm.name, STRONG, kit::foreground()).truncate();
    let mark = if expanded { Some(glyph(&icons::UP, 16.0, kit::muted_text())) } else { kit::mark(state, "capy", 15.0) };
    let summary = row().gap(7.0).items_center().child(say(status, SMALL, kit::muted_text())).children(mark);
    let header = disclosure(state, key, id.clone(), label, expanded)
        .child(kit::logo(state, &vm.provider, LOGO))
        .child(meta(title, &vm.size_label))
        .child(if expanded { summary } else { kit::trailing(summary, None) });
    let body = expanded.then(|| {
        let manager = row()
            .items_center()
            .gap(8.0)
            .child(say(provider, SMALL, kit::muted_text()).grow(1.0).min_w(0.0).truncate())
            .child(say("Managed by Capy", SMALL, kit::foreground()));
        let dock = vm.dock.as_ref().map(|dock| {
            row()
                .gap(12.0)
                .items_start()
                .child(say("Dock", SMALL, kit::muted_text()))
                .child(say(dock, MONO, kit::foreground()).grow(1.0).min_w(0.0).wrap().align(rune::Align::End).help(dock))
        });
        col().gap(8.0).child(manager).children(dock)
    });
    unit(&id, header, None, body)
}

/// What runs or needs a look comes first.
fn rank(vm: &Vm) -> u8 {
    match vm.state {
        VmState::Error => 0,
        _ if vm.problem.is_some() => 0,
        VmState::Busy => 1,
        VmState::Provisioning | VmState::Starting => 2,
        VmState::Ready => 3,
        VmState::Sleeping | VmState::Gone | VmState::Unknown => 4,
    }
}

fn projects<'a>(overview: &'a Overview, vm: &'a Vm) -> impl Iterator<Item = &'a Project> {
    overview.projects.iter().filter(|project| vm.projects.contains(&project.id))
}

fn status(vm: &Vm) -> El {
    let (label, dot, color) = kit::vm_state(vm.state, vm.existing_machine);
    let words = say(label, BODY, color);
    row().gap(8.0).items_center().child(kit::dot(dot)).child(words)
}

pub(super) fn refresh_after(state: &State, vm: &Vm, now: i64) -> Option<i64> {
    if warning_label(state.overview()?, vm).is_some() {
        return None;
    }
    if let Some(at) = vm.sleeps_at {
        return sleep_refresh(at, now);
    }
    let mut open = vm.open_sessions();
    let first = open.next();
    let delay = if state.expanded.as_deref() == Some(&vm.id) || !vm.state.awake() || first.is_none() {
        (now - vm.last_activity_at? < 60_000).then_some(1_000)?
    } else {
        let session = first?;
        if open.next().is_some() {
            return None;
        }
        let age = now - session.activity.since?;
        if age < 60_000 {
            1_000
        } else if session.activity.state.ongoing() {
            60_000 - age % 60_000
        } else {
            return None;
        }
    };
    Some(delay.clamp(1_000, 30_000))
}

fn card(state: &State, overview: &Overview, vm: &Vm, now: i64) -> El {
    let expanded = state.expanded.as_deref() == Some(&vm.id);
    let open = vm.open_sessions().count();
    let preview = || (0..=2).flat_map(|rank| vm.open_sessions().filter(move |s| sessions::rank(s.activity.state) == rank));
    let mut held = Vec::new();
    let mut matching = projects(overview, vm).inspect(|project| {
        if expanded {
            held.push(*project);
        }
    });
    let first = matching.next();
    let more = matching.count();
    let (title, subtitle) = match first {
        Some(project) if vm.named => (vm.name.as_str(), Cow::Owned(format!("{} · {}", project.title, vm.size_label))),
        Some(project) => (project.title.as_str(), Cow::Owned(format!("{} · {}", vm.name, vm.size_label))),
        None => (vm.name.as_str(), Cow::Borrowed(vm.size_label.as_str())),
    };
    let (status, _, color) = kit::vm_state(vm.state, vm.existing_machine);
    let mut label = format!("{} · {} · {} · {} · {}", title, subtitle, vm.provider_label, status, count(open, "open session"));
    let note = warning_label(overview, vm)
        .map(|(text, color)| (Cow::Borrowed(text), color))
        .or_else(|| Some((Cow::Owned(sleeps(vm.sleeps_at?, now)), kit::muted_text())));
    if let Some((text, _)) = &note {
        label.push_str(" · ");
        label.push_str(text);
    }
    let warning = || note.as_ref().map(|(text, color)| moves::ends(say(text.as_ref(), SMALL, *color)));
    let shown = if vm.state.awake() { 2 - usize::from(note.is_some()) } else { 0 };
    let name = say(title, STRONG, kit::foreground()).truncate();
    let show_open = !expanded && open > shown;
    let more = (more > 0).then(|| format!("+{}", count(more, "repo")));
    let extra: Vec<_> = more.into_iter().chain(show_open.then(|| format!("{open} open"))).collect();
    let names = if extra.is_empty() {
        name
    } else {
        row().gap(6.0).items_center().child(name.shrink().min_w(0.0)).child(say(extra.join(" · "), SMALL, kit::muted_text()))
    };
    let detail = || warning().or_else(|| vm.last_activity_at.map(|at| say(ago(at, now), SMALL, kit::muted_text())));
    let trailing = if expanded {
        row().items_center().gap(6.0).children((open > 0).then(|| say(format!("{} open", open), SMALL, kit::muted_text()))).child(glyph(
            &icons::UP,
            16.0,
            kit::muted_text(),
        ))
    } else if let Some(session) = preview().next().filter(|_| vm.state.awake()) {
        let second = warning().or_else(|| preview().nth(1).map(|next| sessions::summary(state, &next))).or_else(|| {
            let at = session.activity.since?;
            let time = if session.activity.state.ongoing() { lasted(now - at) } else { ago(at, now) };
            Some(say(time, SMALL, kit::muted_text()))
        });
        kit::trailing(sessions::summary(state, &session), second)
    } else {
        kit::trailing(say(status, SMALL, color), detail())
    }
    .key(if expanded { "disclosed" } else { "summary" });
    let header = disclosure(state, format!("vm-{}", vm.id), vm.id.clone(), label, expanded)
        .child(kit::logo(state, &vm.provider, LOGO))
        .child(meta(names, &subtitle))
        .child(trailing);
    let error = if vm.state == VmState::Error { &vm.error } else { &vm.problem };
    let body = expanded.then(|| {
        let facts = row()
            .gap(8.0)
            .items_center()
            .child(say(format!("{} · {status}", vm.provider_label), SMALL, kit::muted_text()).grow(1.0).min_w(0.0).truncate())
            .children(detail());
        let mut repos = col().gap(6.0);
        if held.is_empty() {
            repos = repos.child(say("No repository yet", SMALL, kit::muted_text()));
        }
        for project in &held {
            let place = project.vm_ids.iter().position(|id| id == &vm.id).filter(|_| project.vm_ids.len() > 1);
            repos = repos.child(
                row()
                    .gap(8.0)
                    .items_center()
                    .child(kit::project_icon(state, &project.icon, &project.title))
                    .child(say(told_apart(project, &held), BODY, kit::foreground()).grow(1.0).min_w(0.0).truncate())
                    .children(place.map(|n| say(format!("VM {} of {}", n + 1, project.vm_ids.len()), SMALL, kit::muted_text()))),
            );
        }
        let mut body = col().gap(12.0).child(facts).child(repos);
        if open > 0 {
            let mut sessions = col().gap(7.0);
            for session in preview().take(3) {
                sessions = sessions.child(
                    row()
                        .gap(8.0)
                        .items_center()
                        .child(kit::agent_mark(state, session.app, 16.0))
                        .child(say(session.title, BODY, kit::foreground()).grow(1.0).min_w(0.0).truncate().help(session.title))
                        .child(super::sessions::status_label(&session)),
                );
            }
            if open > 3 {
                let mut more = row().gap(6.0).items_center();
                let mut seen = Vec::new();
                for (index, session) in preview().enumerate() {
                    let name = match session.app {
                        crate::model::App::T3(Some(agent)) => agent.kind.as_deref().unwrap_or(&agent.name),
                        crate::model::App::T3(None) => "t3code",
                        crate::model::App::OpenCode(_) => "opencode",
                    };
                    if !seen.contains(&name) {
                        seen.push(name);
                        if index >= 3 {
                            more = more.child(kit::agent_mark(state, session.app, 16.0));
                        }
                    }
                }
                sessions = sessions.child(more.child(say(format!("+{} more in Details", open - 3), SMALL, kit::muted_text())));
            }
            body = body.child(divider()).child(sessions);
        }
        let id = vm.id.clone();
        let visit = state.visit();
        let details = button("vm-details", "Details", None, Look::Secondary, true, move |state: &mut State, tx: &mut Tx| {
            if state.visit() != visit || state.overview().and_then(|data| data.vm(&id)).is_none() {
                return;
            }
            state.remember_row("page-content", format!("unit-{id}"), tx);
            state.show_vm(id.clone());
            tx.focus_when_shown("vm-page", false);
        });
        body.child(power_actions(state, overview, vm).child(details.flex_basis(0.0).grow(1.0)))
    });
    unit(&vm.id, header, error.as_deref(), body)
}

fn warning_label(overview: &Overview, vm: &Vm) -> Option<(&'static str, rune::Color)> {
    if vm.full_disk.is_some() {
        Some(("Disk full", kit::destructive()))
    } else if overview.moving(vm) {
        Some((if vm.moving_from.is_some() { "Being filled" } else { "Moving" }, kit::primary()))
    } else if vm.moving_from.is_some() {
        Some(("Incomplete copy", kit::warning()))
    } else if vm.moved_to.is_some() {
        Some(("Moved", kit::muted_text()))
    } else if vm.distrusted.is_some() {
        Some(("Not trusted", kit::warning()))
    } else if vm.sleep_when_done {
        Some(("Sleep scheduled", kit::muted_text()))
    } else if vm.stats.as_ref().is_some_and(|stats| stats.high_memory) {
        Some(("High memory", kit::destructive()))
    } else if vm.spot_risk.as_ref().is_some_and(|risk| risk.level == "high") {
        Some(("Likely to stop", kit::warning()))
    } else if let Some(update) = &vm.t3_update {
        Some((if update.installing { "Updating T3" } else { "T3 update pending" }, kit::muted_text()))
    } else if vm.update_pending {
        Some(("Update pending", kit::muted_text()))
    } else if vm.skills_pending {
        Some(("Sync pending", kit::muted_text()))
    } else {
        None
    }
}

pub(super) fn sleep_refresh(at: i64, now: i64) -> Option<i64> {
    (at > now).then(|| ((at - now - 1) % 60_000 + 1).clamp(1_000, 30_000))
}

fn sleeps(at: i64, now: i64) -> String {
    if at <= now { "Sleeps soon".into() } else { format!("Sleeps in {} min", (at - now + 59_999) / 60_000) }
}

pub(super) fn detail_tab(state: &mut State, key: &rune::KeyEvent, tx: &mut Tx) -> bool {
    if key.key != rune::Key::Tab || key.mods.cmd || key.mods.ctrl || key.mods.alt {
        return false;
    }
    let Some(overview) = state.overview() else { return false };
    let Some(vm) = state.vm.as_deref().and_then(|id| overview.vm(id)) else { return false };
    let no_actions = state.busy() || overview.moving(vm);
    if key.mods.shift && tx.focused() == Some("vm-back") {
        if !no_actions {
            return false;
        }
        tx.focus_previous_in("vm-page", true);
    } else if key.mods.shift {
        tx.focus_previous_in("panel", true);
    } else {
        if tx.focused() == Some("vm-delete") {
            return false;
        }
        if no_actions
            && let Some(id) = tx.focused().and_then(|key| key.strip_prefix("pull-"))
            && vm.all_sessions().filter(|session| session.pull_request.is_some()).last().is_some_and(|session| session.id == id)
        {
            return false;
        }
        tx.focus_next_in("panel", true);
    }
    state.detail_tab_order = true;
    true
}

pub(super) fn details(state: &State, overview: &Overview, index: usize, lists: &mut Lists) -> El {
    let vm = &overview.vms[index];
    let now = lists.now;
    let head = row()
        .h(56.0)
        .px(12.0)
        .gap(10.0)
        .items_center()
        .border_sides([0.0, 0.0, 1.0, 0.0], kit::line())
        .child(super::navigation::back_button("vm-back", super::navigation::back_label(state)))
        .child(kit::logo(state, &vm.provider, LOGO))
        .child(
            col().grow(1.0).min_w(0.0).gap(1.0).child(say(&vm.name, TITLE, kit::foreground()).truncate().help(&vm.name)).child(status(vm)),
        )
        .child(super::navigation::deployment(state).max_w(112.0));

    // In the dashboard's order. What VM Bridge last did goes before the sessions, which can be hundreds.
    let mut body = col().gap(20.0).child(facts(overview, vm, now));
    if vm.full_disk.is_some() {
        body = body.child(kit::problem("Disk full. Free up space before continuing."));
    }
    if let Some(risk) = vm.spot_risk.as_ref().filter(|risk| !risk.reasons.is_empty()) {
        let high = risk.level == "high";
        let surface =
            if high { kit::message(&icons::ALERT, kit::warning()) } else { row().px(12.0).py(9.0).radius(12.0).fill(kit::card()) };
        body = body.child(surface.child(say(risk.reasons.join(" "), BODY, kit::foreground()).grow(1.0).min_w(0.0).wrap()));
    }
    body = body.children(vm.error.as_ref().map(|words| kit::problem(words)));
    body = body.children(vm.problem.as_ref().filter(|_| vm.state != VmState::Error).map(|words| kit::problem(words)));
    if vm.state.awake() {
        body = body.child(resources(vm.stats.as_ref(), now));
    }

    let repositories: Vec<El> = projects(overview, vm)
        .map(|project| {
            let branch = project.branch.as_deref().unwrap_or_default();
            let branch = say(branch, MONO, kit::muted_text()).max_w(180.0).truncate();
            row()
                .pl(12.0)
                .items_center()
                .child(kit::project_icon(state, &project.icon, &project.title))
                .child(kit::entry(&*project.title, None, branch).grow(1.0).min_w(0.0))
        })
        .collect();
    let repositories = if repositories.is_empty() { kit::nothing("None yet. Clone one from T3.") } else { kit::rows(repositories) };
    body = body.child(kit::section("Repositories", None, repositories));
    body = body.children(activity(state, &vm.id, now));

    let sessions = sessions::on_vm(state, overview, index, lists);
    body = body.child(kit::section("Sessions", None, sessions));

    // Mostly things to read, with little to move the focus to: it takes the focus itself, and Up and Down scroll it.
    let page = super::scroller("vm", body).focusable(true).label(&*vm.name).focus_ring(2.0, -2.0, kit::primary());
    let page = super::paged(page, None).scroll_bar_styled(kit::scroll_bar());
    col().shrink().min_h(0.0).child(head).child(page).children(super::pager(state, "vm-page")).child(actions(state, overview, vm))
}

fn facts(overview: &Overview, vm: &Vm, now: i64) -> El {
    let (size, place, missing) = match vm.provider.as_str() {
        "ssh" => ("Machine", "Address", "Not picked yet"),
        "aws" => ("Machine", "Instance", "Not created"),
        _ => ("Size", "Sandbox", "Not created"),
    };
    // An SSH machine's ID is its address, then the VM that has it.
    let id = vm.sandbox_id.as_ref().map(|id| if vm.provider == "ssh" { id.split('#').next().unwrap_or(id).into() } else { id.clone() });
    let or = |value: &Option<String>, missing: &str| value.clone().unwrap_or_else(|| missing.into());
    let place: String = place.into();
    let mut facts: Vec<(String, String)> = vec![
        ("Provider".into(), vm.provider_label.clone()),
        (size.into(), vm.size_label.clone()),
        (place.clone(), or(&id, missing)),
        ("T3".into(), or(&vm.t3_version, "Not installed")),
        ("Created".into(), ago(vm.created_at, now)),
        ("Last activity".into(), vm.last_activity_at.map_or("never".into(), |at| ago(at, now))),
    ];
    if let Some(at) = vm.sleeps_at {
        facts.push(("Sleeps".into(), if at <= now { "Soon".into() } else { format!("In {} min", (at - now + 59_999) / 60_000) }));
    }
    if let Some(target) = &vm.moved_to {
        facts.push(("Moved to".into(), target.clone()));
    } else if let Some(source) = &vm.moving_from {
        let label = if overview.moving(vm) { "Move from" } else { "Incomplete copy of" };
        facts.push((label.into(), source.clone()));
    } else if overview.moving(vm) {
        facts.push(("Move".into(), "In progress".into()));
    }
    if let Some(risk) = &vm.spot_risk {
        facts.push((format!("Chance {} stops it", vm.provider_label), sentence(&risk.level)));
    }
    kit::boxed(col().gap(8.0).children(facts.into_iter().map(|(label, value)| {
        // Only what someone may copy into a terminal reads as code.
        let style = if label == place && id.is_some() { MONO } else { kit::SMALL };
        row()
            .gap(24.0)
            .justify_between()
            .items_center()
            .child(say(label, BODY, kit::muted_text()))
            .child(moves::ends(say(value, style, kit::foreground()).shrink().truncate()))
    })))
}

fn resources(stats: Option<&Stats>, now: i64) -> El {
    let Some(stats) = stats else {
        return kit::section("Resources", None, kit::nothing("Measuring"));
    };
    let whole = |share: f32| format!("{}%", (share * 100.0).round());
    let memory = stats.memory.map(|memory| kit::meter("Memory", gigabytes(memory.used, memory.total), memory.share(), stats.high_memory));
    let pressure = stats.memory_pressure.map(|share| reading("Memory pressure", format!("{share:.1}%"), share >= 10.0));
    let cpu = stats.cpu.map(|cpu| {
        let cores = if cpu.cores == 1.0 { "core" } else { "cores" };
        kit::meter("CPU", format!("{} of {} {cores}", whole(cpu.usage), cpu.cores), cpu.usage, false)
    });
    let disk = stats.disk.map(|disk| kit::meter("Disk", gigabytes(disk.used, disk.total), disk.share(), false));
    let gpus = stats.gpus.iter().enumerate().flat_map(|(index, one)| {
        let label = if stats.gpus.len() > 1 { format!("GPU {}", index + 1) } else { "GPU".into() };
        gpu(one, &label, whole)
    });
    let updated = moves::ends(say(format!("Updated {}", ago(stats.at, now)), SMALL, kit::faint()));
    let content = col().gap(12.0).children(memory).children(pressure).children(cpu).children(disk).children(gpus);
    kit::section("Resources", Some(updated), kit::boxed(content))
}

/// One number of a VM that has no limit to fill.
fn reading(label: &str, value: String, high: bool) -> El {
    let color = if high { kit::destructive() } else { kit::foreground() };
    row().justify_between().items_center().child(say(label, BODY, kit::muted_text())).child(moves::ends(say(value, kit::SMALL, color)))
}

fn gpu(gpu: &Gpu, label: &str, whole: impl Fn(f32) -> String) -> Vec<El> {
    // "NVIDIA GeForce RTX 4090" reads as "RTX 4090".
    let name = gpu.name.strip_prefix("NVIDIA ").unwrap_or(&gpu.name).trim_start();
    let name = name.strip_prefix("GeForce ").unwrap_or(name);
    let mut lines = vec![match gpu.usage {
        Some(usage) => kit::meter(label, format!("{} of {name}", whole(usage)), usage, false),
        None => reading(label, name.into(), false),
    }];
    if let Some(memory) = gpu.memory {
        lines.push(kit::meter(&format!("{label} memory"), gigabytes(memory.used, memory.total), memory.share(), false));
    }
    if let Some(heat) = gpu.temperature {
        lines.push(reading(&format!("{label} temperature"), format!("{}°C", heat.round()), heat >= 85.0));
    }
    if let Some(power) = gpu.power {
        let limit = power.limit.map_or(String::new(), |limit| format!(" / {}", limit.round()));
        lines.push(reading(&format!("{label} power"), format!("{}{limit} W", power.draw.round()), false));
    }
    lines
}

/// The last things VM Bridge did with this VM, newest first.
fn activity(state: &State, vm: &str, now: i64) -> Option<El> {
    let lines: Vec<El> = state
        .server()
        .log
        .for_vm(vm)
        .map(|event| {
            let failed = event.status.as_deref() == Some("error");
            let words = match (&event.reason, failed) {
                (Some(reason), true) => format!("{}: {reason}", sentence(&event.operation)),
                _ => sentence(&event.operation),
            };
            row()
                .gap(12.0)
                .items_start()
                .child(say(words, BODY, if failed { kit::destructive() } else { kit::foreground() }).grow(1.0).min_w(0.0).max_lines(2))
                .child(say(ago(event.at, now), kit::SMALL, kit::muted_text()).pt(1.0))
        })
        .collect();
    (!lines.is_empty()).then(|| kit::section("Recent activity", None, kit::boxed(col().gap(8.0).children(lines))))
}

/// "wake VM" reads as "Wake VM".
fn sentence(words: &str) -> String {
    let mut letters = words.chars();
    letters.next().map(|first| first.to_uppercase().chain(letters).collect()).unwrap_or_default()
}

#[derive(Clone, Copy, PartialEq)]
enum Power {
    Sleep,
    CancelSleep,
    Wake,
    Create,
}

fn power_options(overview: &Overview, vm: &Vm) -> [Option<Power>; 2] {
    if overview.moving(vm) {
        return [None, None];
    }
    let failed = vm.state == VmState::Error;
    let can_sleep = vm.state.awake() || (failed && vm.sandbox_id.is_some());
    let can_wake = (failed || vm.state == VmState::Sleeping || vm.state.settling())
        && vm.distrusted.is_none()
        && vm.moved_to.is_none()
        && vm.moving_from.is_none();
    [
        can_sleep.then_some(if vm.sleep_when_done { Power::CancelSleep } else { Power::Sleep }),
        can_wake.then_some(if failed && vm.sandbox_id.is_none() { Power::Create } else { Power::Wake }),
    ]
}

fn power_actions(state: &State, overview: &Overview, vm: &Vm) -> El {
    row().gap(8.0).children(power_options(overview, vm).into_iter().flatten().map(|action| {
        let (key, label, icon, route) = match action {
            Power::Sleep => ("vm-sleep", "Sleep", &icons::MOON, "sleep"),
            Power::CancelSleep => ("vm-cancel-sleep", "Cancel sleep", &icons::MOON, "sleep"),
            Power::Wake => ("vm-wake", "Wake", &icons::POWER, "wake"),
            Power::Create => ("vm-create", "Try again", &icons::POWER, "create"),
        };
        let id = vm.id.clone();
        let created = vm.created_at;
        let press = state.on_server(move |s| {
            let Some(data) = s.overview() else { return };
            let Some(vm) = data.vm(&id) else { return };
            if s.busy() || vm.created_at != created || vm.state.settling() || !power_options(data, vm).contains(&Some(action)) {
                return;
            }
            let path = format!("/vms/{id}/{route}");
            s.call(if action == Power::CancelSleep { Call::delete(path) } else { Call::post(path, json!({})) });
        });
        button(key, label, Some(icon), Look::Secondary, !state.busy() && !vm.state.settling(), press).flex_basis(0.0).grow(1.0)
    }))
}

fn actions(state: &State, overview: &Overview, vm: &Vm) -> El {
    let free = !state.busy() && !overview.moving(vm);
    let bar = power_actions(state, overview, vm).padding(12.0).border_sides([1.0, 0.0, 0.0, 0.0], kit::line());
    let id = vm.id.clone();
    let action = if vm.existing_machine { "Release" } else { "Delete" };
    bar.child(
        button(
            "vm-delete",
            action,
            Some(&icons::TRASH),
            Look::Destructive,
            free,
            state.on_server(move |state| {
                if state.vm.as_ref() == Some(&id) {
                    state.confirm = state.overview().and_then(|data| removal(data, &id));
                }
            }),
        )
        .flex_basis(0.0)
        .grow(1.0),
    )
}

/// What deleting a VM loses, in the dashboard's words. A machine the user already has is released instead.
pub(crate) fn removal(overview: &Overview, id: &str) -> Option<Confirm> {
    let vm = overview.vm(id)?;
    if overview.moving(vm) {
        return None;
    }
    let action = if vm.existing_machine { "Release" } else { "Delete" };
    let text = if vm.existing_machine && vm.provider == "aws" {
        "VM Bridge stops the instance and frees it for another VM. Its disk is kept, but its T3 threads are cleared when a VM uses it again.".into()
    } else if vm.existing_machine {
        let mut warning = String::from(
            "VM Bridge removes /workspace/.vmbridge from the machine: T3, OpenCode, sign-ins and this VM's threads and workflows, with any work in their worktrees that is not pushed. The machine stays on and keeps everything else, such as the repositories in /workspace.",
        );
        if vm.distrusted.is_some() {
            warning.push_str(" A new VM can then use this machine. If you do not trust it, take it off your list in Accounts first.");
        }
        warning
    } else if let Some(target) = &vm.moved_to {
        format!("Everything in /workspace moved to {target}. Files elsewhere on this VM are lost.")
    } else {
        let held: Vec<_> = projects(overview, vm).collect();
        let mut warning = if vm.workflows.is_empty() {
            String::from("Its disk and any work that is not pushed are lost.")
        } else {
            format!("Its T3 workflows ({}), its disk and any work that is not pushed are lost.", listed(&vm.workflows))
        };
        if !held.is_empty() {
            let names: Vec<_> = held.iter().map(|project| told_apart(project, &held)).collect();
            warning.push_str(&format!(" It holds {}.", listed(&names)));
        }
        warning
    };
    let call = Call::delete(format!("/vms/{}", vm.id));
    let machine = Machine { vm: vm.id.clone(), provider: vm.provider.clone(), sandbox: vm.sandbox_id.clone(), created_at: vm.created_at };
    Some(Confirm { machine: Some(machine), title: format!("{action} {}?", vm.name), text, action, act: Act::Call(call) })
}

/// A project's name, with its owner's when another one here has the same.
fn told_apart(project: &Project, all: &[&Project]) -> String {
    let owner = project.url.trim_end_matches('/').rsplit('/').nth(1).filter(|owner| !owner.is_empty());
    match owner {
        Some(owner) if all.iter().filter(|other| other.title == project.title).count() > 1 => format!("{owner}/{}", project.title),
        _ => project.title.clone(),
    }
}
