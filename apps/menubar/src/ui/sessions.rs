use rune::{Cursor, El, Tx, col, row};

use super::kit::{self, SMALL, SMALL_STRONG, STRONG, glyph, say};
use super::{Lists, icons};
use crate::format::{ended, lasted};
use crate::model::{Activity, Overview, PullRequest, Session, SessionState};
use crate::state::{ReturnTo, State};

/// How long "Done" shows before it becomes how long ago, as in the dashboard.
const DONE_MS: i64 = 10_000;

pub(super) fn refresh_after<'a>(sessions: impl Iterator<Item = Session<'a>>, now: i64) -> i64 {
    let mut delay = 30_000;
    for session in sessions {
        let Activity { state, since: Some(at) } = session.activity else { continue };
        let age = now - at;
        if state.ongoing() && age < 60_000 {
            return 1_000;
        }
        if state == SessionState::Done && age < DONE_MS {
            delay = delay.min(DONE_MS - age);
        }
        if state.ongoing() {
            delay = delay.min(60_000 - age.rem_euclid(60_000));
        }
    }
    delay.max(1_000)
}

#[derive(Clone, Copy)]
struct Entry {
    vm: usize,
    session: usize,
}

impl Entry {
    fn get(self, data: &Overview) -> Session<'_> {
        data.vms[self.vm].all_sessions().nth(self.session).unwrap()
    }
}

const SESSION_ROWS: &str = "session-rows";
const ROW_GAP: f32 = 3.0;
const INSET: f32 = 12.0;

enum Row {
    Session(Entry),
    Recent(usize),
}

fn rows(state: &State, entries: Vec<Row>, lists: &mut Lists, places: bool) -> El {
    let now = lists.now;
    lists.rows(
        state,
        entries,
        if places { ROW_GAP } else { 6.0 },
        |state, row| match row {
            Row::Session(entry) => rune::TextStr::from_args(format_args!("session-{}", entry.get(state.overview().unwrap()).id)),
            Row::Recent(_) => "group-Recent".into(),
        },
        move |state, row| match row {
            Row::Session(entry) => {
                let data = state.overview().unwrap();
                session_row(state, data, &entry.get(data), now, places)
            }
            Row::Recent(count) => col()
                .key("group-Recent")
                .px(INSET)
                .pt(16.0 - ROW_GAP)
                .pb(4.0 - ROW_GAP)
                .child(kit::section_header("Recent", Some(total(*count)))),
        },
    )
}

fn total(count: usize) -> El {
    say(count.to_string(), SMALL, kit::muted_text())
}

pub(super) fn on_vm(state: &State, data: &Overview, index: usize, lists: &mut Lists) -> El {
    let vm = &data.vms[index];
    let mut has_links = false;
    let entries: Vec<_> = vm
        .all_sessions()
        .enumerate()
        .map(|(session, row)| {
            has_links |= row.pull_request.is_some();
            Row::Session(Entry { vm: index, session })
        })
        .collect();
    if entries.is_empty() {
        return kit::nothing("No sessions");
    }
    lists.eager |= state.detail_tab_order && has_links;
    let content = rows(state, entries, lists, false);
    lists.windowed &= has_links;
    content
}

pub(super) fn list(state: &State, overview: &Overview, lists: &mut Lists) -> El {
    let mut entries = Vec::new();
    let mut active = 0;
    for (vm, machine) in overview.vms.iter().enumerate() {
        for (session, row) in machine.all_sessions().enumerate() {
            let priority = rank(row.activity.state);
            active += usize::from(priority < 2);
            entries.push(((priority, std::cmp::Reverse(row.activity.since)), Entry { vm, session }));
        }
    }
    if entries.is_empty() {
        return kit::empty("No sessions yet", None);
    }
    entries.sort_by_key(|(order, _)| *order);
    let recent = entries.len() - active;
    let mut entries: Vec<_> = entries.into_iter().map(|(_, entry)| Row::Session(entry)).collect();
    if active > 0 && recent > 0 {
        entries.insert(active, Row::Recent(recent));
    }
    let (title, count) = if active == 0 { ("Recent", recent) } else { ("Active", active) };
    let idle = (active == 0).then(|| kit::empty("Nothing is running", None));
    col()
        .gap(4.0)
        .children(idle)
        .child(kit::section_header(title, Some(total(count))).px(INSET))
        .child(rows(state, entries, lists, true).key(SESSION_ROWS).directional_focus())
}

pub(super) fn rank(state: SessionState) -> u8 {
    match state {
        SessionState::Approval | SessionState::Input => 0,
        SessionState::Working | SessionState::Starting | SessionState::Waiting => 1,
        SessionState::Failed | SessionState::Done | SessionState::Idle => 2,
    }
}

fn short_status(state: SessionState) -> &'static str {
    match state {
        SessionState::Approval => "Review",
        SessionState::Input => "Input",
        _ => kit::session_state(state).0,
    }
}

fn status_color(status: SessionState) -> rune::Color {
    if status.needs_you() || status == SessionState::Failed { kit::session_state(status).2 } else { kit::muted_text() }
}

pub(super) fn status_label(session: &Session) -> El {
    let status = session.activity.state;
    let color = status_color(status);
    say(short_status(status), if status.needs_you() { SMALL_STRONG } else { SMALL }, color)
}

pub(super) fn summary(state: &State, session: &Session) -> El {
    row()
        .items_center()
        .gap(7.0)
        .help(format!("{} · {}", session.title, kit::session_state(session.activity.state).0))
        .child(status_label(session))
        .child(kit::agent_mark(state, session.app, 15.0))
}

fn session_row(state: &State, overview: &Overview, session: &Session, now: i64, places: bool) -> El {
    let project = overview.project(session.project_id);
    let mut subtitle = String::new();
    if let Some(project) = project {
        subtitle.push_str(&project.title);
        subtitle.push_str(" · ");
    }
    if places {
        subtitle.push_str(&session.vm.name);
        subtitle.push_str(" · ");
    }
    for ch in session.model.unwrap_or("No model").chars() {
        subtitle.push(if ch == ' ' { '\u{a0}' } else { ch });
    }
    let caption = say(&subtitle, SMALL, kit::muted_text()).max_lines(2);
    let caption = match project {
        Some(p) => row().items_center().gap(4.0).child(kit::project_icon(state, &p.icon, &p.title)).child(caption.shrink().min_w(0.0)),
        None => caption,
    };
    let info = col().grow(1.0).min_w(0.0).gap(3.0).child(say(session.title, STRONG, kit::foreground()).max_lines(2)).child(caption);
    let status = session.activity.state;
    let time = session.activity.since.map(|at| if status.ongoing() { lasted(now - at) } else { ended(at, now) });
    let (activity, time_left) = activity(session.activity, now, time.as_deref(), session.pull_request.is_some());
    let tail = kit::trailing(activity, session.pull_request.map(|pull| pull_request(state, session.id, pull)).or(time_left));
    let card = row()
        .key(format!("session-{}", session.id))
        .px(INSET)
        .py(10.0)
        .gap(12.0)
        .items_center()
        .radius(11.0)
        .help(format!("{} · {subtitle}", session.title))
        .child(kit::app(state, session.app))
        .child(info)
        .child(tail);
    if !places {
        return card;
    }
    let visit = state.visit();
    let vm = session.vm.id.clone();
    let id = session.id.to_owned();
    let mut label = format!("{} · {subtitle} · {}", session.title, kit::session_state(status).0);
    if let Some(time) = time {
        label.push(' ');
        label.push_str(&time);
    }
    label.push_str(" · Show VM");
    card.role("button")
        .label(label)
        .focusable(true)
        .focus_ring(2.0, 0.0, kit::primary())
        .cursor(Cursor::Pointer)
        .hover_fill(kit::muted())
        .on_press(move |state: &mut State, tx: &mut Tx| {
            if state.visit() != visit || !state.has_session(&vm, &id) {
                return;
            }
            state.remember_row(SESSION_ROWS, format!("session-{id}"), tx);
            state.show_vm(vm.clone());
            state.return_to = ReturnTo::Session(id.clone());
            tx.focus_when_shown("vm-page", false);
        })
}

/// What a session is doing, and how long for when that goes on the line below: a pull request takes that line.
fn activity(activity: Activity, now: i64, time: Option<&str>, one_line: bool) -> (El, Option<El>) {
    let Activity { state, since } = activity;
    let (full, image, _) = kit::session_state(state);
    if state == SessionState::Done
        && since.is_some_and(|at| now - at >= DONE_MS)
        && let Some(time) = time
    {
        return (say(time, SMALL, kit::muted_text()), None);
    }
    let color = status_color(state);
    let time = time.map(|t| say(t, kit::SMALL, kit::muted_text()));
    let (beside, below) = if one_line { (time, None) } else { (None, time) };
    let status = row()
        .gap(5.0)
        .items_center()
        .help(full)
        .children((state.needs_you() || state == SessionState::Failed).then(|| glyph(image, 14.0, color)))
        .child(say(short_status(state), if state.needs_you() { SMALL_STRONG } else { SMALL }, color))
        .children(beside);
    (status, below)
}

fn pull_request(state: &State, session: &str, pull: &PullRequest) -> El {
    let (label, image, color) = match pull.state.as_str() {
        "draft" => ("Draft", &icons::PR_DRAFT, kit::muted_text()),
        "merged" => ("Merged", &icons::PR_MERGED, kit::adaptive(0x6d37bf, 0xc4b5fd)),
        "closed" => ("Closed", &icons::PR_CLOSED, kit::destructive()),
        _ => ("Open", &icons::PR_OPEN, kit::success()),
    };
    let visit = state.visit();
    let url = pull.url.clone();
    row()
        .key(format!("pull-{session}"))
        .role("link")
        .label(format!("{label} pull request #{}", pull.number))
        .h(32.0)
        .my(-8.0)
        .gap(4.0)
        .items_center()
        .radius(4.0)
        .focusable(true)
        .focus_ring(2.0, 1.0, kit::primary())
        .cursor(Cursor::Pointer)
        .on_press(move |state: &mut State, tx: &mut Tx| {
            if state.visit() != visit {
                return;
            }
            let _ = tx.open_url(&url);
        })
        .child(glyph(image, 14.0, color))
        .child(say(pull.number.to_string(), SMALL_STRONG, color))
}
