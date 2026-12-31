//! The panel under the menu bar icon.

mod devices;
mod icons;
mod kit;
pub mod logos;
pub mod moves;
mod navigation;
#[cfg(test)]
mod parity;
mod secrets;
mod sessions;
mod settings;
mod signin;
mod vms;

pub(crate) use vms::removal;

use rune::{Align, Color, Cursor, Cx, El, ScrollSpec, Side, Tx, col, el, row, spacer};
use rune_kit::ScrollBar;

use crate::alerts::{Goes, Highlight};
use crate::format::count;
use crate::state::{Menu, Pager, ReturnTo, State, Status, Tab};
use kit::{BODY, Look, SMALL, SMALL_STRONG, STRONG, button, glyph, icon_button, say};

/// The width never changes. The height is the most the panel takes until it knows its screen: it is as tall as its page.
pub const SIZE: (f32, f32) = (400.0, 620.0);
/// The least a page takes, so a list of one VM does not leave the panel mostly empty.
const MIN_HEIGHT: f32 = 240.0;
/// Room for an open menu or a question over a short page, and for the pages before there is anything to list.
const ROOMY_HEIGHT: f32 = 390.0;
/// The bar that scrolls a page with clicks.
const PAGER_HEIGHT: f32 = 40.0;
pub const RADIUS: f32 = 22.0;
pub const MATERIAL_LIMIT: usize = 6;

const TABS: [(Tab, &str, &str); 5] = [
    (Tab::Vms, "tab-vms", "VMs"),
    (Tab::Sessions, "tab-sessions", "Sessions"),
    (Tab::Secrets, "tab-secrets", "Secrets"),
    (Tab::Devices, "tab-devices", "Devices"),
    (Tab::Settings, "tab-settings", "Settings"),
];

pub fn tab_key(tab: Tab) -> &'static str {
    TABS[tab as usize].1
}

pub fn view(state: &State, cx: &mut Cx<State>) -> El {
    kit::appearance(cx.system_dark(), cx.system_reduced_transparency(), cx.system_increased_contrast());
    cx.reduced_motion(cx.system_reduced_motion());
    let now = cx.unix_ms();
    let mut lists = Lists { now, eager: cx.a11y_active() || cx.system_screen_reader(), windowed: false };
    let ready = state.overview().is_some() && !state.adding;
    if state.open {
        if let Some(delay) = refresh_after(state, now) {
            cx.wake_at_unix(now + delay);
        }
        if let Some(toast) = &state.toast {
            cx.wake_at_unix(toast.until);
        }
    }
    // When a page goes, its focus would move to whatever comes next, such as Quit, where a second Enter would press it.
    cx.no_focus_rescue();
    // Enter presses what has the focus, as Space does.
    cx.press_on_return();

    let roomy = !ready || state.menu.is_some() || state.confirm.is_some();
    let mut panel = kit::edged(kit::glass(col(), RADIUS, kit::background()))
        .key("panel")
        .frame_motion(moves::ease())
        .w_full()
        .min_h(if roomy { ROOMY_HEIGHT } else { MIN_HEIGHT }.min(state.room))
        .max_h(state.room)
        .clip_rounded(RADIUS)
        .directional_focus()
        .on_escape(back);
    if !ready {
        panel = panel.child(navigation::header(state, now)).child(moves::reveal(signin::view(state)));
    } else if state.vm.is_some() {
        panel = panel.child(page(state, &mut lists));
    } else {
        let mut content = col()
            .key("viewport")
            .shrink()
            .min_h(0.0)
            .grow(1.0)
            .clip_soft(0.0)
            .transition(rune::Transition::none())
            .frame_motion(moves::ease());
        if matches!(state.tab, Tab::Vms | Tab::Sessions) {
            content = content.child(navigation::header(state, now)).child(navigation::tabs(state.tab, false));
        } else {
            content = content.child(navigation::admin_header(state));
        }
        let paged = pager(state, page_key(state.tab));
        panel = panel.child(content.child(page(state, &mut lists)).children(paged).child(spacer()));
    }
    if lists.windowed && state.vm.is_none() {
        let selection_boundary = el().pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0)).keeps_text_selection().a11y_hidden();
        panel = panel.child(selection_boundary);
    }
    if let Some(toast) = &state.toast {
        panel = panel.child(toast_card(&toast.text, toast.bad));
    }
    if ready && state.vm.is_none() {
        panel = panel.child(navigation::tabs(state.tab, true));
    }
    if lists.windowed && state.vm.is_some() && !state.detail_tab_order && state.menu.is_none() && state.confirm.is_none() {
        panel = panel.on_key_preview(vms::detail_tab);
    }
    if let Some(menu) = state.menu {
        panel = panel.child(menu_card(state, menu, now));
    }
    if let Some(confirm) = &state.confirm {
        panel = panel.child(confirm_card(&confirm.title, &confirm.text, confirm.action));
    }
    panel
}

/// Escape goes back a step, and closes the panel from its first page. Not in the window's `on_key`, which a focused field
/// keeps the first Escape from. An open menu or question takes it before this.
fn back(state: &mut State, tx: &mut Tx) {
    if state.adding {
        state.adding = false;
    } else if state.env_form.is_some() {
        state.close_env_form();
    } else if state.vm.is_some() {
        state.close_vm(tx);
    } else if state.overview().is_some() && !matches!(state.tab, Tab::Vms | Tab::Sessions) {
        state.return_home(tx);
    } else if state.tab == Tab::Vms && state.expanded.take().is_some() {
        tx.motion_curve(moves::ease());
    } else {
        tx.close_window();
    }
}

fn refresh_after(state: &State, now: i64) -> Option<i64> {
    let refresh = page_refresh(state, now);
    refresh.or_else(|| (state.menu == Some(Menu::Servers)).then_some(30_000))
}

fn page_refresh(state: &State, now: i64) -> Option<i64> {
    let data = state.overview().filter(|_| !state.adding)?;
    if let Some(vm) = state.vm.as_deref().and_then(|id| data.vm(id)) {
        let recent = |at: i64| now - at < 60_000;
        if recent(vm.created_at)
            || vm.last_activity_at.is_some_and(recent)
            || (vm.state.awake() && vm.stats.as_ref().is_some_and(|s| recent(s.at)))
            || state.server().log.for_vm(&vm.id).any(|event| recent(event.at))
        {
            return Some(1_000);
        }
        let sleep = vm.sleeps_at.and_then(|at| vms::sleep_refresh(at, now)).unwrap_or(30_000);
        return Some(sleep.min(sessions::refresh_after(vm.all_sessions(), now)));
    }
    match state.tab {
        Tab::Vms => {
            let mut delay = 30_000;
            for vm in &data.vms {
                if let Some(next) = vms::refresh_after(state, vm, now) {
                    delay = delay.min(next);
                    if delay == 1_000 {
                        break;
                    }
                }
            }
            Some(delay)
        }
        Tab::Sessions => Some(sessions::refresh_after(data.vms.iter().flat_map(|vm| vm.all_sessions()), now)),
        Tab::Secrets => data.providers.iter().any(|one| one.setup.state == "building" && one.setup.started_at.is_some()).then_some(1_000),
        Tab::Devices => data.clients.iter().map(|device| if now - device.created_at < 60_000 { 1_000 } else { 30_000 }).min(),
        Tab::Settings => None,
    }
}

pub fn open_dashboard(state: &mut State, tx: &mut Tx) {
    open_page(state, tx, "");
}

fn open_page(state: &mut State, tx: &mut Tx, page: &str) {
    let url = format!("{}/dashboard{page}", state.server().origin);
    match tx.open_url(&url) {
        Ok(()) => tx.close_window(),
        Err(_) => state.say("Could not open the browser", true),
    }
}

struct Lists {
    now: i64,
    eager: bool,
    windowed: bool,
}

impl Lists {
    fn rows<T: 'static>(
        &mut self,
        state: &State,
        entries: Vec<T>,
        gap: f32,
        key: impl Fn(&State, &T) -> rune::TextStr + 'static,
        build: impl Fn(&State, &T) -> El + 'static,
    ) -> El {
        const EAGER_ROWS: usize = 16;
        let stack = col().gap(gap);
        if self.eager || entries.len() <= EAGER_ROWS {
            return stack.children(entries.iter().map(|entry| build(state, entry)));
        }
        self.windowed = true;
        let entries = std::rc::Rc::new(entries);
        let keys = entries.clone();
        let stack = if state.vm.is_some() {
            stack
        } else {
            let stack = if state.tab == Tab::Sessions && state.room >= SIZE.1 { stack.virtual_overscan(0.6, 0.15) } else { stack };
            stack.selection_group(true).caret_browsing(true).caret_row_stops(true).tab_index(-1)
        };
        stack.growth(rune::GrowthSpec::default()).virtual_rows_key_with(
            entries.len(),
            58.0,
            move |state: &State, i, emit| emit(key(state, &keys[i]).as_str()),
            move |state: &State, i| build(state, &entries[i]),
        )
    }
}

fn page(state: &State, lists: &mut Lists) -> El {
    let now = lists.now;
    let Some(overview) = state.overview() else { return el() };
    let open = state.vm.as_deref().and_then(|id| overview.vms.iter().position(|vm| vm.id == id));
    let (key, content) = match (state.tab, open) {
        (_, Some(i)) => return moves::reveal(vms::details(state, overview, i, lists).key(format!("page-{}", overview.vms[i].id))),
        (Tab::Vms, None) => ("vms", vms::list(state, overview, lists)),
        (Tab::Sessions, _) => ("sessions", sessions::list(state, overview, lists)),
        (Tab::Secrets, _) => ("secrets", secrets::view(state, overview, now)),
        (Tab::Devices, _) => ("devices", devices::view(state, overview, now)),
        (Tab::Settings, _) => ("settings", settings::view(state, overview)),
    };
    // Highlights stay on the first page: elsewhere they would push down what someone came for.
    let highlights = (state.tab == Tab::Vms).then(|| notices(state, now)).flatten();
    let page = scroller(key, col().gap(8.0).children(highlights).child(content.key("page-content")));
    moves::reveal(paged(page, Some(state.tab)).scroll_bar_styled(kit::scroll_bar()))
}

fn page_key(tab: Tab) -> &'static str {
    match tab {
        Tab::Vms => "vms-page",
        Tab::Sessions => "sessions-page",
        Tab::Secrets => "secrets-page",
        Tab::Devices => "devices-page",
        Tab::Settings => "settings-page",
    }
}

/// Keeps up with how far a page is scrolled, for its `pager` and to come back to a list where it was.
fn paged(page: El, tab: Option<Tab>) -> El {
    page.on_scroll_offset_state(move |state: &mut State, at, tx| {
        let (offset, max) = (at.offset[1], at.max[1]);
        match tab {
            Some(Tab::Vms) => state.list_at = Some(offset),
            Some(Tab::Sessions) => state.sessions_at = offset,
            _ => {}
        }
        // The pager takes room of its own, which must not be why it is needed.
        let taken = if state.pager.is_some() { PAGER_HEIGHT } else { 0.0 };
        let pager = (max > taken + 0.5).then_some(Pager { up: offset > 0.5, down: offset < max - 0.5 });
        if state.pager == pager {
            tx.live_only();
        }
        state.pager = pager;
    })
}

/// Scrolls a page that does not fit with clicks alone, for anyone without a wheel or trackpad to scroll with.
fn pager(state: &State, page: &'static str) -> Option<El> {
    let Pager { up, down } = state.pager?;
    let step = |key, image, label: &str, pages: i32, on: bool| {
        let button = row().key(key).role("button").label(label).h(32.0).flex_basis(0.0).grow(1.0).center().radius(16.0).child(glyph(
            image,
            18.0,
            if on { kit::foreground() } else { kit::muted_text() },
        ));
        if !on {
            return button.disabled(true).opacity(0.4);
        }
        button
            .fill(kit::muted())
            .focusable(true)
            // Tab already scrolls to whatever it reaches, so these are no extra stops on its way.
            .tab_index(-1)
            .focus_ring(2.0, 0.0, kit::primary())
            .cursor(Cursor::Pointer)
            .hover_fill(kit::accent())
            .press_scale(0.98)
            .on_press(move |_: &mut State, tx: &mut Tx| tx.scroll_page(page, pages))
    };
    let bar = row().key("pager").h(PAGER_HEIGHT).px(14.0).gap(8.0).items_center();
    Some(bar.child(step("page-up", &icons::UP, "Scroll up", -1, up)).child(step("page-down", &icons::DOWN, "Scroll down", 1, down)))
}

/// The scrolling body of a page, under the tabs: as tall as its content, or what is left of the panel.
fn scroller(key: &str, content: El) -> El {
    col()
        .key(format!("{key}-page"))
        .shrink()
        .min_h(0.0)
        .scroll(ScrollSpec::default())
        .scroll_edge_fade(16.0)
        .child(if matches!(key, "vms" | "sessions") { content.px(10.0).py(5.0) } else { content.px(16.0).pt(10.0).pb(16.0) })
}

/// What needs attention, most of it one press from where to deal with it.
fn notices(state: &State, now: i64) -> Option<El> {
    const SHOWN: usize = 3;
    let server = state.server();
    let notices = server.shown_notices(now).map(|notice| {
        let tag = notice.tag.clone();
        let surface =
            if tag.starts_with("disk-") { kit::message(&icons::ALERT, kit::warning()) } else { kit::message(&icons::BELL, kit::primary()) };
        let words = col()
            .grow(1.0)
            .min_w(0.0)
            .gap(1.0)
            .child(say(&*notice.title, STRONG, kit::foreground()).wrap())
            .children((!notice.body.is_empty()).then(|| say(&*notice.body, SMALL, kit::muted_text()).wrap()));
        moves::reveal(surface.key(format!("notice-{tag}"))).child(words).child(icon_button(
            format!("dismiss-{tag}"),
            &icons::CLOSE,
            &format!("Dismiss {}", notice.title),
            move |state: &mut State, tx: &mut Tx| {
                tx.motion_curve(moves::ease());
                state.dismiss(&tag);
            },
        ))
    });
    let shown: Vec<_> = notices.take(SHOWN).collect();
    (!shown.is_empty()).then(|| moves::reveal(col().key("notices").gap(6.0).children(shown)))
}

fn highlight(state: &State, line: Highlight) -> El {
    let visit = state.visit();
    let color = if line.bad { kit::destructive() } else { kit::warning() };
    moves::joins(kit::message(&icons::ALERT, color).fill(Color::TRANSPARENT).key(line.key.clone()))
        .role("button")
        .focusable(true)
        .focus_ring(2.0, -2.0, kit::primary())
        .cursor(Cursor::Pointer)
        .hover_fill(kit::accent())
        .help(&line.text)
        .child(say(&*line.text, BODY, kit::foreground()).grow(1.0).min_w(0.0).max_lines(3))
        .child(glyph(&icons::RIGHT, 14.0, kit::muted_text()))
        .on_press(move |state: &mut State, tx: &mut Tx| {
            if state.visit() != visit
                || state.menu != Some(Menu::Alerts)
                || !state
                    .server()
                    .highlights(crate::format::now_ms())
                    .iter()
                    .any(|current| current.key == line.key && current.goes == line.goes)
            {
                return;
            }
            match line.goes {
                Goes::Addresses => open_page(state, tx, "?view=settings&tab=addresses"),
                _ => {
                    state.follow(&line.goes, tx);
                    state.return_to = ReturnTo::Alerts;
                    tx.focus_when_shown(if state.vm.is_some() { "vm-page" } else { "admin-back" }, false);
                }
            }
        })
}

fn menu_card(state: &State, menu: Menu, now: i64) -> El {
    let item = |key: String, before: Option<El>, label: &str, detail: Option<&str>, on: bool| {
        let spoken = detail.map_or(label.to_owned(), |detail| format!("{label} {detail}"));
        let mut item = row().key(key).role("menuitem").label(spoken).h(32.0).px(8.0).gap(8.0).items_center().radius(10.0).children(before);
        item = item.help(label).child(say(label, BODY, kit::foreground()).grow(1.0).min_w(0.0).truncate());
        if let Some(detail) = detail {
            item = item.child(say(detail, SMALL, kit::muted_text()));
        }
        if on {
            item.focusable(true).cursor(Cursor::Pointer).hover_fill(kit::accent()).focus_highlight(kit::accent())
        } else {
            item.disabled(true).opacity(0.5)
        }
    };
    let card = kit::floating(col(), 16.0)
        .key("menu")
        .role("menu")
        .w(236.0)
        .padding(5.0)
        // Up and Down move through it, and the focus goes back to its button.
        .focus_group()
        .modal(true, |state: &mut State| state.menu = None);
    let mut items = col().key("menu-items").shrink().min_h(0.0).scroll(ScrollSpec::default());
    // A menu longer than the room beside its button scrolls.
    let mut alert_title = None;
    let card = match menu {
        Menu::Usage => {
            if let Some(overview) = state.overview() {
                items = items.child(navigation::usage(overview));
            }
            moves::fade(card).anchored_fit("usage", Side::Bottom, Align::Start, 4.0).anchored_in("panel")
        }
        Menu::Alerts => {
            let lines = state.server().highlights(now);
            if lines.is_empty() {
                items = items.child(kit::empty("No alerts", None))
            } else {
                alert_title = Some(count(lines.len(), "alert"));
            }
            for (index, line) in lines.into_iter().enumerate() {
                if index > 0 {
                    items = items.child(el().h(1.0).ml(37.0).mr(12.0).fill(kit::line()));
                }
                let entry = highlight(state, line);
                items = items.child(if index == 0 { entry.autofocus() } else { entry });
            }
            // Too wide to end under the bell without covering the other side of the header: it ends under the last button.
            moves::fade(card.w(314.0)).anchored_fit("dashboard", Side::Bottom, Align::End, 4.0).anchored_in("panel")
        }
        Menu::Servers => {
            let secondary =
                !state.adding && state.overview().is_some() && (state.vm.is_some() || !matches!(state.tab, Tab::Vms | Tab::Sessions));
            for (index, server) in state.servers.iter().enumerate() {
                let color = if server.status == Status::Online { kit::success() } else { kit::faint() };
                let current = index == state.current;
                let detail = if current {
                    None
                } else {
                    let waiting = server.alert_count(now);
                    (waiting > 0).then(|| count(waiting, "alert"))
                };
                let mut entry = item(format!("server-{index}"), Some(kit::dot(color)), server.name(), detail.as_deref(), true);
                if index == 0 {
                    entry = entry.autofocus();
                }
                if current && !state.adding {
                    entry = entry.child(glyph(&icons::TICK, 14.0, kit::foreground()));
                }
                items = items.child(entry.on_press(move |state: &mut State, tx: &mut Tx| {
                    if state.menu != Some(Menu::Servers) {
                        return;
                    }
                    if current && !state.adding && secondary {
                        state.menu = None;
                    } else {
                        state.show_server(index);
                        state.restore_scroll(tx);
                    }
                }));
            }
            if secondary {
                items = items.child(
                    item("dashboard".into(), Some(glyph(&icons::OPEN, 14.0, kit::muted_text())), "Open dashboard", None, true).on_press(
                        |state: &mut State, tx: &mut Tx| {
                            state.menu = None;
                            open_dashboard(state, tx);
                        },
                    ),
                );
            }
            if !state.adding {
                items = items.child(el().h(1.0).my(2.0).fill(kit::line())).child(
                    item("server-add".into(), Some(glyph(&icons::ADD, 14.0, kit::muted_text())), "Add a deployment", None, true)
                        .on_press(|state: &mut State| state.start_adding()),
                );
            }
            moves::fade(card)
                .anchored_fit("servers", Side::Bottom, if secondary { Align::End } else { Align::Start }, 4.0)
                .anchored_in("panel")
        }
        Menu::NewVm | Menu::DefaultProvider => {
            let mut first = true;
            for provider in state.overview().into_iter().flat_map(|overview| &overview.providers) {
                let ready = menu == Menu::DefaultProvider || provider.setup.state != "building";
                let mut entry = item(
                    format!("provider-{}", provider.id),
                    Some(kit::logo(state, &provider.id, 18.0)),
                    &provider.label,
                    (!ready).then_some("Setting up"),
                    ready,
                );
                if menu == Menu::DefaultProvider && provider.is_default {
                    entry = entry.child(glyph(&icons::TICK, 14.0, kit::foreground()));
                }
                if ready {
                    if first {
                        entry = entry.autofocus();
                        first = false;
                    }
                    let id = provider.id.clone();
                    entry = entry.on_press(state.on_server(move |state| {
                        if state.menu != Some(menu) || state.busy() {
                            return;
                        }
                        state.menu = None;
                        if !state.overview().is_some_and(|data| {
                            data.providers.iter().any(|p| p.id == id && (menu == Menu::DefaultProvider || p.setup.state != "building"))
                        }) {
                            return;
                        }
                        state.call(if menu == Menu::NewVm { vms::create(&id) } else { settings::make_default(&id) });
                    }));
                }
                items = items.child(entry);
            }
            let anchor = if menu == Menu::NewVm { "new-vm" } else { "default-provider" };
            moves::fade(card).anchored_fit(anchor, Side::Bottom, Align::End, 4.0).anchored_in("panel")
        }
    };
    let title = match menu {
        Menu::Servers => "Deployments",
        Menu::Alerts => alert_title.as_deref().unwrap_or("Alerts"),
        Menu::Usage => "Usage",
        Menu::NewVm => "New VM",
        Menu::DefaultProvider => "Default provider",
    };
    // Shorter than its button, which is made to be easy to hit.
    let heading = row()
        .h(24.0)
        .pl(8.0)
        .items_center()
        .child(say(title, SMALL_STRONG, kit::muted_text()))
        .child(spacer())
        .child(icon_button("close-menu", &icons::CLOSE, "Close", |s: &mut State| s.menu = None));
    card.child(heading).child(items.scroll_bar_styled(kit::scroll_bar()))
}

fn confirm_card(title: &str, words: &str, action: &str) -> El {
    let message = col()
        .key("confirm-message")
        .focusable(true)
        .label(title)
        .shrink()
        .min_h(0.0)
        .gap(8.0)
        .scroll(ScrollSpec::default())
        .child(say(title, kit::TITLE, kit::foreground()).role("heading").wrap().align(Align::Center))
        .child(say(words, BODY, kit::muted_text()).wrap().align(Align::Center));
    let card = kit::floating(col(), 18.0)
        .key("confirm")
        .max_h_frac(0.9)
        .role("alertdialog")
        .label(title)
        .w(320.0)
        .padding(18.0)
        .gap(8.0)
        .child(message.scroll_bar_styled(kit::scroll_bar()))
        .child(
            row()
                .pt(10.0)
                .gap(8.0)
                .child(
                    button("confirm-cancel", "Cancel", None, Look::Secondary, true, |state: &mut State| state.confirm = None)
                        .grow(1.0)
                        .autofocus(),
                )
                .child(button("confirm-go", action, None, Look::ConfirmDestructive, true, |state: &mut State| state.confirmed()).grow(1.0)),
        )
        .modal(true, |state: &mut State| state.confirm = None);
    el().key("confirm-scrim")
        .pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))
        .center()
        .fill(Color::BLACK.alpha(0.28))
        .child(moves::fade(card))
}

fn toast_card(words: &str, bad: bool) -> El {
    let (image, color) = if bad { (&icons::ALERT, kit::destructive()) } else { (&icons::TICK, kit::success()) };
    let card = kit::floating(row(), 16.0)
        // Another message comes in as one, instead of changing the words of the last.
        .key(format!("toast-{words}"))
        .role(if bad { "alert" } else { "status" })
        .max_w(360.0)
        .px(12.0)
        .py(9.0)
        .gap(8.0)
        .items_center()
        .child(glyph(image, 15.0, color))
        .child(say(words, SMALL_STRONG, kit::foreground()).shrink().max_lines(3));
    row().key("toast-place").py(6.0).justify_center().child(moves::fade(card))
}

#[cfg(test)]
mod tests {
    use rune::{Env, Key, KeyEvent, Runtime};

    use super::*;

    /// The form that adds a server, with the caret in its address and `key` pressed.
    fn adding(key: Key) -> Runtime<State> {
        let mut state = State::new(None);
        state.start_adding();
        state.fields.address.focused = true;
        let mut panel = Runtime::new(state, view, SIZE, Env::new(true, 2.0));
        panel.frame(0.0);
        panel.key(KeyEvent { key, mods: Default::default() });
        panel.frame(0.0);
        panel
    }

    #[test]
    fn a_closed_panel_does_not_keep_time() {
        let mut panel = Runtime::new(State::new(None), view, SIZE, Env::new(true, 2.0));
        panel.frame(0.0);
        assert!(panel.next_wake().is_none());
        panel.update(|state, tx| state.opened(tx));
        panel.frame(0.0);
        assert!(panel.next_wake().is_none());
        panel.update(|state, _| state.say("Hello", false));
        panel.frame(0.0);
        assert!(panel.next_wake().is_some());
    }

    #[test]
    fn the_password_has_the_caret_whenever_the_panel_opens() {
        let caret = |panel: &Runtime<State>| panel.elements().into_iter().find(|part| part.focused).and_then(|part| part.key);
        let mut panel = Runtime::new(State::new(None), view, SIZE, Env::new(true, 2.0));
        panel.update(|state, tx| state.opened(tx));
        panel.frame(0.0);
        assert_eq!(caret(&panel), None, "it still connects");
        panel.update(|state, _| state.servers[0].status = Status::SignedOut(None));
        panel.frame(0.0);
        assert_eq!(caret(&panel).as_deref(), Some("password"));
        // Closed with the focus elsewhere, then opened again.
        panel.update(|_, tx| tx.focus("quit", true));
        panel.frame(0.0);
        assert_eq!(caret(&panel).as_deref(), Some("quit"));
        panel.update(|state, tx| state.opened(tx));
        panel.frame(0.0);
        assert_eq!(caret(&panel).as_deref(), Some("password"));
    }

    #[test]
    fn the_form_that_adds_a_server_shows_no_other_servers_status() {
        let status = |panel: &Runtime<State>| panel.elements().iter().any(|part| part.text.as_deref() == Some("Signed out"));
        let mut state = State::new(None);
        state.servers[0].status = Status::SignedOut(None);
        let mut panel = Runtime::new(state, view, SIZE, Env::new(true, 2.0));
        panel.frame(0.0);
        assert!(status(&panel));
        panel.update(|state, tx| {
            tx.instant();
            state.start_adding();
        });
        panel.frame(0.0);
        assert!(!status(&panel));
    }

    #[test]
    fn an_email_address_is_hidden_until_it_is_pressed() {
        let sample: serde_json::Value = serde_json::from_str(include_str!("../../tests/sample.json")).unwrap();
        let mut state = State::new(None);
        state.servers[0].overview = serde_json::from_value(sample["overview"].clone()).unwrap();
        state.tab = Tab::Secrets;
        let mut panel = Runtime::new(state, view, SIZE, Env::new(true, 2.0));
        let shown = |panel: &mut Runtime<State>| {
            panel.frame(0.0);
            panel.elements().iter().any(|part| [&part.text, &part.label].into_iter().flatten().any(|text| text.contains("dev@example.com")))
        };
        assert!(!shown(&mut panel));
        let hidden =
            panel.elements().into_iter().find(|part| part.label.as_deref().is_some_and(|label| label.starts_with("Show "))).unwrap();
        let [x, y, w, h] = hidden.rect;
        panel.pointer_down(x + w / 2.0, y + h / 2.0);
        panel.pointer_up(x + w / 2.0, y + h / 2.0);
        assert!(shown(&mut panel));
    }

    #[test]
    fn whatever_can_be_pressed_can_be_reached_with_tab() {
        let sample: serde_json::Value = serde_json::from_str(include_str!("../../tests/sample.json")).unwrap();
        for (tab, vm) in TABS.map(|(tab, ..)| (tab, None)).into_iter().chain([(Tab::Vms, Some("vm1")), (Tab::Vms, Some("vm2"))]) {
            let mut state = State::new(None);
            state.servers[0].overview = serde_json::from_value(sample["overview"].clone()).unwrap();
            state.tab = tab;
            state.vm = vm.map(str::to_owned);
            let mut panel = Runtime::new(state, view, SIZE, Env::new(true, 2.0));
            panel.frame(0.0);
            let parts = panel.elements();
            let pressed = parts.iter().filter(|part| matches!(part.role, "button" | "link" | "switch" | "tab") && !part.disabled);
            let missed: Vec<_> = pressed.filter(|part| !part.focusable).map(|part| (&part.key, &part.label)).collect();
            assert!(missed.is_empty(), "{tab:?} {vm:?}: {missed:?}");
        }
    }

    #[test]
    fn a_vm_closes_to_where_its_card_was() {
        let sample: serde_json::Value = serde_json::from_str(include_str!("../../tests/sample.json")).unwrap();
        let mut state = State::new(None);
        state.servers[0].overview = serde_json::from_value(sample["overview"].clone()).unwrap();
        let size = (SIZE.0, 320.0);
        state.room = size.1;
        let mut panel = Runtime::new(state, view, size, Env::new(true, 2.0));
        let vm = panel.state.overview().unwrap().vms.last().unwrap().id.clone();
        let top = |panel: &mut Runtime<State>| {
            for _ in 0..90 {
                panel.frame(1.0 / 60.0);
            }
            panel.elements().into_iter().find(|part| part.key.as_deref() == Some(&format!("vm-{vm}"))).map(|part| part.rect[1])
        };
        let resting = top(&mut panel).unwrap();
        panel.update(|_, tx| tx.scroll_to_instant("vms-page", 0.0, 200.0));
        let scrolled = top(&mut panel).unwrap();
        assert!(scrolled < resting);
        panel.update(|state, _| state.show_vm(vm.clone()));
        assert_eq!(top(&mut panel), None);
        panel.update(|state, tx| state.close_vm(tx));
        assert_eq!(top(&mut panel), Some(scrolled));
        // Opened from another tab, where the list was not shown.
        panel.update(|state, _| state.show_tab(Tab::Sessions));
        assert_eq!(top(&mut panel), None);
        panel.update(|state, _| {
            state.show_tab(Tab::Vms);
            state.show_vm(vm.clone());
        });
        assert_eq!(top(&mut panel), None);
        panel.update(|state, tx| state.close_vm(tx));
        assert!(top(&mut panel).unwrap() < resting);
    }

    #[test]
    fn an_update_notification_opens_where_the_update_is() {
        let sample: serde_json::Value = serde_json::from_str(include_str!("../../tests/sample.json")).unwrap();
        // The click may start the app, which has no answer from VM Bridge yet.
        for starts_the_app in [false, true] {
            let mut panel = Runtime::new(State::new(None), view, SIZE, Env::new(true, 2.0));
            let answer = |panel: &mut Runtime<State>| {
                let overview = serde_json::from_value(sample["overview"].clone()).unwrap();
                panel.update_if(move |state, tx| state.receive(state.servers[0].id, crate::link::Event::Overview(Box::new(overview)), tx));
            };
            let settle = |panel: &mut Runtime<State>| {
                for _ in 0..90 {
                    panel.frame(1.0 / 60.0);
                }
            };
            if !starts_the_app {
                answer(&mut panel);
            }
            panel.update(|state, tx| state.show_notice(crate::state::LOCAL, crate::model::UPDATE, tx));
            settle(&mut panel);
            if starts_the_app {
                answer(&mut panel);
                settle(&mut panel);
            }
            let button = panel.elements().into_iter().find(|part| part.key.as_deref() == Some("update")).unwrap();
            assert!((0.0..SIZE.1 - 30.0).contains(&button.rect[1]), "starts the app: {starts_the_app}, {:?}", button.rect);
        }
    }

    #[test]
    fn a_value_that_gets_longer_stays_inside_the_panel() {
        let sample: serde_json::Value = serde_json::from_str(include_str!("../../tests/sample.json")).unwrap();
        let mut state = State::new(None);
        state.servers[0].overview = serde_json::from_value(sample["overview"].clone()).unwrap();
        state.vm = Some("vm1".into());
        let pressure = |state: &mut State, share| {
            let vm = state.servers[0].overview.as_mut().unwrap().vms.iter_mut().find(|vm| vm.id == "vm1").unwrap();
            vm.stats.as_mut().unwrap().memory_pressure = Some(share);
        };
        let end = |panel: &Runtime<State>, words: &str| {
            let value = panel.elements().into_iter().find(|part| part.text.as_deref() == Some(words)).unwrap();
            value.rect[0] + value.text_size.unwrap()[0]
        };
        pressure(&mut state, 0.4);
        let mut panel = Runtime::new(state, view, SIZE, Env::new(true, 2.0));
        panel.frame(0.0);
        let edge = end(&panel, "0.4%");
        panel.update(|state, tx| {
            tx.animated();
            pressure(state, 12.5);
        });
        for _ in 0..20 {
            panel.frame(1.0 / 60.0);
            assert!((end(&panel, "12.5%") - edge).abs() < 0.5);
        }
    }

    /// The open panel on `tab` of the sample server, in a window it does not have to fill.
    pub(super) fn sample(tab: Tab) -> Runtime<State> {
        let sample: serde_json::Value = serde_json::from_str(include_str!("../../tests/sample.json")).unwrap();
        let mut state = State::new(None);
        state.servers[0].overview = serde_json::from_value(sample["overview"].clone()).unwrap();
        state.tab = tab;
        let mut panel = Runtime::new(state, |state, cx| col().child(view(state, cx)), SIZE, Env::new(true, 2.0));
        panel.update(|state, tx| state.opened(tx));
        settle(&mut panel);
        panel
    }

    pub(super) fn settle(panel: &mut Runtime<State>) {
        for _ in 0..60 {
            panel.frame(1.0 / 60.0);
        }
    }

    pub(super) fn press(panel: &mut Runtime<State>, key: Key) {
        panel.key(KeyEvent { key, mods: Default::default() });
        settle(panel);
    }

    pub(super) fn focus(panel: &Runtime<State>) -> Option<String> {
        panel.elements().into_iter().find(|part| part.focused).and_then(|part| part.key)
    }

    #[test]
    fn the_panel_is_as_tall_as_its_page_up_to_its_room() {
        let height =
            |panel: &Runtime<State>| panel.elements().into_iter().find(|part| part.key.as_deref() == Some("panel")).unwrap().rect[3];
        assert_eq!(height(&sample(Tab::Settings)), SIZE.1);
        let mut panel = sample(Tab::Devices);
        let short = height(&panel);
        assert!((MIN_HEIGHT..SIZE.1).contains(&short), "{short}");
        panel.update(|state, _| state.room = 300.0);
        settle(&mut panel);
        assert_eq!(height(&panel), 300.0);
    }

    #[test]
    fn the_arrow_keys_reach_everything_from_the_moment_the_panel_opens() {
        let mut panel = sample(Tab::Vms);
        assert_eq!(focus(&panel).as_deref(), Some("tab-vms"));
        press(&mut panel, Key::Right);
        assert_eq!((panel.state.tab, focus(&panel).as_deref()), (Tab::Sessions, Some("tab-sessions")));
        press(&mut panel, Key::Down);
        assert!(focus(&panel).unwrap().starts_with("session-"), "{:?}", focus(&panel));
        press(&mut panel, Key::Enter);
        assert!(panel.state.vm.is_some());
    }

    #[test]
    fn a_vms_page_scrolls_with_the_arrow_keys() {
        let mut panel = sample(Tab::Vms);
        panel.update(|state, _| state.show_vm("vm1".into()));
        settle(&mut panel);
        let provider =
            |panel: &Runtime<State>| panel.elements().into_iter().find(|part| part.text.as_deref() == Some("Provider")).unwrap().rect[1];
        let resting = provider(&panel);
        for _ in 0..4 {
            press(&mut panel, Key::Down);
        }
        assert!(provider(&panel) < resting, "{:?}", focus(&panel));
    }

    #[test]
    fn an_open_menu_takes_the_focus_and_gives_it_back() {
        let mut panel = sample(Tab::Settings);
        panel.update(|_, tx| tx.focus("default-provider", true));
        settle(&mut panel);
        press(&mut panel, Key::Enter);
        let first = focus(&panel).unwrap();
        assert!(first.starts_with("provider-"), "{first}");
        press(&mut panel, Key::Down);
        assert_ne!(focus(&panel).unwrap(), first);
        press(&mut panel, Key::Escape);
        assert!(panel.state.menu.is_none());
        assert_eq!(focus(&panel).as_deref(), Some("default-provider"));
    }

    #[test]
    fn a_long_menu_over_a_short_page_scrolls_inside_the_panel() {
        let mut panel = sample(Tab::Vms);
        panel.update(|state, _| {
            state.servers[0].notices.clear();
            let overview = state.servers[0].overview.as_mut().unwrap();
            overview.vms.clear();
            let provider = overview.providers[0].clone();
            overview.providers = vec![provider; 14];
            for (index, provider) in overview.providers.iter_mut().enumerate() {
                provider.id = format!("p{index}");
            }
        });
        settle(&mut panel);
        panel.update(|_, tx| tx.focus("new-vm", true));
        settle(&mut panel);
        press(&mut panel, Key::Enter);
        assert_eq!(focus(&panel).as_deref(), Some("provider-p0"));
        let bottom = |panel: &Runtime<State>, key: &str| {
            let [_, top, _, height] = panel.elements().into_iter().find(|part| part.key.as_deref() == Some(key)).unwrap().rect;
            top + height
        };
        assert!(bottom(&panel, "menu") < bottom(&panel, "panel"));
        assert!(bottom(&panel, "provider-p13") > bottom(&panel, "menu"));
        for _ in 0..13 {
            press(&mut panel, Key::Down);
        }
        assert_eq!(focus(&panel).as_deref(), Some("provider-p13"));
        assert!(bottom(&panel, "provider-p13") <= bottom(&panel, "menu"));
    }

    #[test]
    fn enter_in_a_field_submits_it() {
        assert!(adding(Key::Enter).state.address_error.is_some());
    }

    #[test]
    fn one_escape_goes_back_from_a_focused_field() {
        assert!(!adding(Key::Escape).state.adding);
    }

    #[test]
    fn nothing_takes_the_focus_of_a_page_that_goes() {
        let mut panel = adding(Key::Enter);
        assert!(panel.has_focus());
        panel.update(|state, tx| {
            tx.instant();
            state.adding = false;
        });
        panel.frame(0.0);
        assert!(!panel.has_focus());
    }
}
