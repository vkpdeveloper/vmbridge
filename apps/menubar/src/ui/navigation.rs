use std::f32::consts::{FRAC_PI_2, TAU};

use super::kit::{self, BODY, SMALL, STRONG, glyph, say};
use super::{TABS, icons, open_dashboard, vms};
use crate::format::{count, money};
use crate::model::{BudgetLevel, CapyState, Overview};
use crate::state::{Menu, ReturnTo, State, Status, Tab};
use rune::{Cursor, El, FocusGroupAxis, LineCap, Path, Shape, Tx, col, el, row, spacer};

pub fn back_label(state: &State) -> &'static str {
    if state.env_form.is_some() {
        "Secrets"
    } else if state.return_to == ReturnTo::Alerts {
        "Alerts"
    } else {
        TABS[state.home as usize].2
    }
}

pub fn back_button(key: &'static str, label: &'static str) -> El {
    kit::edged(kit::glass(row(), 16.0, kit::card()))
        .key(key)
        .role("button")
        .label(format!("Back to {label}"))
        .focusable(true)
        .focus_ring(2.0, 0.0, kit::primary())
        .cursor(Cursor::Pointer)
        .center()
        .gap(3.0)
        .h(32.0)
        .pl(7.0)
        .pr(12.0)
        .hover_fill(kit::selected())
        .press_scale(0.98)
        .on_press(super::back)
        .child(glyph(&icons::BACK, 15.0, kit::primary()))
        .child(say(label, STRONG, kit::primary()))
}

fn switcher(description: &str) -> El {
    row()
        .key("servers")
        .role("button")
        .label(format!("{description} · Switch deployment"))
        .help(description)
        .min_h(30.0)
        .px(4.0)
        .gap(4.0)
        .items_center()
        .shrink()
        .min_w(0.0)
        .radius(9.0)
        .focusable(true)
        .focus_ring(2.0, 0.0, kit::primary())
        .cursor(Cursor::Pointer)
        .hover_fill(kit::accent())
        .on_press(|state: &mut State| state.menu = Some(Menu::Servers))
}

pub fn deployment(state: &State) -> El {
    let server = state.server();
    let name = server.name();
    let title = say(name, SMALL, kit::muted_text()).shrink().min_w(0.0).truncate().align(rune::Align::End);
    let offline = matches!(server.status, Status::Offline(_));
    let (button, text) = if offline {
        let text = col().items_end().min_w(0.0).shrink().gap(2.0).child(title).child(say("Reconnecting", SMALL, kit::warning()));
        (switcher(&format!("{name} · Reconnecting")), text)
    } else {
        (switcher(name), title)
    };
    button.justify_end().pl(8.0).child(text).child(glyph(&icons::DOWN, 12.0, kit::muted_text()))
}

pub fn admin_header(state: &State) -> El {
    let label = match state.env_form {
        Some(Some(_)) => "Edit variable",
        Some(None) => "Add variable",
        None => TABS[state.tab as usize].2,
    };
    let server = state.server();
    let back = back_label(state);
    let version = (label, back, server.name(), matches!(server.status, Status::Offline(_)));
    rune::memo("subhead", version, || {
        let slot = || row().flex_basis(0.0).grow(1.0).min_w(0.0).items_center();
        super::moves::reveal(
            row()
                .h(52.0)
                .px(12.0)
                .gap(8.0)
                .items_center()
                .child(slot().child(back_button("admin-back", back)))
                .child(say(label, kit::TITLE, kit::foreground()).key("admin-title").role("heading"))
                .child(slot().child(deployment(state).grow(1.0))),
        )
    })
}

fn activity(overview: &Overview) -> (usize, usize) {
    let sandboxes = overview.sandboxes();
    let awake =
        overview.vms.iter().filter(|vm| vm.state.awake()).count() + sandboxes.iter().filter(|vm| vm.state == CapyState::Running).count();
    (awake, overview.vms.len() + sandboxes.len())
}

fn ring(awake: usize, total: usize) -> El {
    let on = kit::primary();
    let off = kit::foreground().alpha(0.19);
    el().size(22.0, 22.0).shape_with(move |_, _| {
        let arc = |a, b| Path::arc([11.0, 11.0], 8.2, a - FRAC_PI_2, b - FRAC_PI_2);
        if total > 12 {
            let share = TAU * awake as f32 / total as f32;
            return Shape::new().stroke_path(&arc(0.0, TAU), 2.3, LineCap::Round, off).stroke_path(
                &arc(0.0, share),
                2.3,
                LineCap::Round,
                on,
            );
        }
        let step = TAU / total.max(1) as f32;
        let gap = if total <= 1 { 0.0 } else { 0.19 };
        (0..total.max(1)).fold(Shape::new(), |s, i| {
            let start = i as f32 * step;
            s.stroke_path(&arc(start + gap, start + step - gap), 2.3, LineCap::Round, if i < awake { on } else { off })
        })
    })
}

pub fn usage(overview: &Overview) -> El {
    let (awake, total) = activity(overview);
    let budget = &overview.budget;
    let spent = money(budget.spent.amount, budget.spent.partial);
    let amount = match budget.monthly_usd {
        Some(limit) => format!("{spent} of {}", money(limit, false)),
        None => spent,
    };
    let mut groups = std::collections::BTreeMap::<&str, (usize, usize)>::new();
    let vms = overview.vms.iter().map(|vm| (vm.provider_label.as_str(), vm.state.awake()));
    let capy = overview.sandboxes().iter().map(|vm| ("Capy", vm.state == CapyState::Running));
    for (provider, running) in vms.chain(capy) {
        let group = groups.entry(provider).or_default();
        group.0 += usize::from(running);
        group.1 += 1;
    }
    col()
        .padding(10.0)
        .gap(9.0)
        .child(row().gap(7.0).items_center().child(ring(awake, total)).child(say(
            format!("{awake} of {total} awake"),
            STRONG,
            kit::foreground(),
        )))
        .children(groups.into_iter().map(|(name, (n, all))| {
            row().items_center().child(say(name, BODY, kit::muted_text()).grow(1.0).truncate()).child(say(
                format!("{n} of {all}"),
                SMALL,
                kit::foreground(),
            ))
        }))
        .child(
            row()
                .key("usage-budget")
                .autofocus()
                .role("menuitem")
                .label(format!("This month {amount} · Monthly budget"))
                .focusable(true)
                .cursor(Cursor::Pointer)
                .radius(9.0)
                .padding(8.0)
                .items_center()
                .fill(kit::muted())
                .focus_highlight(kit::accent())
                .child(col().gap(2.0).child(say("This month", SMALL, kit::muted_text())).child(say(amount, STRONG, kit::foreground())))
                .child(spacer())
                .child(glyph(&icons::RIGHT, 14.0, kit::muted_text()))
                .on_press(|state: &mut State, tx: &mut Tx| {
                    state.show_tab(Tab::Settings);
                    tx.scroll_key_to("budget-section", 0.0)
                }),
        )
}

pub fn header(state: &State, now: i64) -> El {
    let server = state.server();
    let (color, words) = match &server.status {
        Status::Online => (kit::success(), "Live"),
        Status::Connecting => (kit::faint(), "Connecting"),
        Status::SignedOut(_) => (kit::faint(), "Signed out"),
        Status::NotSetUp => (kit::warning(), "Not set up"),
        Status::Offline(_) if server.overview.is_some() => (kit::warning(), "Reconnecting"),
        Status::Offline(_) => (kit::faint(), "Offline"),
    };
    let name = if state.adding { "Add a deployment" } else { server.name() };
    let online = server.status == Status::Online;
    let overview = state.overview().filter(|_| !state.adding);
    let counts = overview.map(activity);
    let budget = overview.map(|data| {
        let budget = &data.budget;
        (budget.level as u8, budget.spent.amount.to_bits(), budget.spent.partial, budget.monthly_usd.map(f64::to_bits))
    });
    let alerts = overview.map_or(0, |_| server.alert_count(now));
    let create = overview.map(|data| vms::NewVm::available(state, data));
    let key = if overview.is_some() { "toolbar" } else { "signin-toolbar" };
    let version = (state.visit(), name, words, state.adding, counts, budget, alerts, create);
    rune::memo(key, version, || {
        let title = row()
            .gap(4.0)
            .items_center()
            .child(say(name, kit::TITLE, kit::foreground()).shrink().min_w(0.0).truncate())
            .child(glyph(&icons::DOWN, 12.0, kit::muted_text()));
        // Says in words what the ring beside it draws, or why there is nothing to draw.
        let words = match counts {
            Some((_, 0)) if online => "No VMs".to_owned(),
            Some((awake, total)) if online => format!("{awake} of {total} awake"),
            _ => words.to_owned(),
        };
        let spoken = if state.adding { name.to_owned() } else { format!("{name} {words}") };
        let summary = (!state.adding).then(|| {
            let dot = (counts.is_none() || !online).then(|| kit::dot(color));
            row().gap(6.0).items_center().children(dot).child(say(words, SMALL, kit::muted_text()).shrink().min_w(0.0).truncate())
        });
        let switcher = switcher(&spoken).h(40.0).child(col().shrink().min_w(0.0).child(title).children(summary));
        let mut head = row().h(52.0).pl(12.0).pr(14.0).gap(4.0).items_center();
        if let (Some(data), Some((awake, total))) = (overview, counts) {
            let spent = data.budget.spent;
            let label = format!("{awake} of {total} awake · {} this month", money(spent.amount, spent.partial));
            let tone = kit::budget_color(data.budget.level);
            head = head.child(
                el().key("usage")
                    .role("button")
                    .label(&label)
                    .help(&label)
                    .size(32.0, 32.0)
                    .center()
                    .radius(16.0)
                    .cursor(Cursor::Pointer)
                    .focusable(true)
                    .focus_ring(2.0, 0.0, tone)
                    .hover_fill(kit::accent())
                    .press_scale(0.97)
                    .child(ring(awake, total))
                    .on_press(|s: &mut State| s.menu = Some(Menu::Usage)),
            );
        }
        head = head.child(switcher).child(spacer());
        let mut controls = row().gap(8.0).items_center();
        if let (Some(data), Some(create)) = (overview, create) {
            if online
                && data.budget.level != BudgetLevel::Ok
                && let Some(limit) = data.budget.monthly_usd.filter(|v| *v > 0.0)
            {
                let share = data.budget.spent.amount / limit;
                let value = crate::format::percent(share);
                let color = kit::budget_color(data.budget.level);
                let label = if share >= 10.0 { "Over budget".into() } else { format!("Budget {value}") };
                head = head.child(kit::badge(label, color).help(format!("{value} of monthly budget")));
            }
            let label = count(alerts, "alert");
            let bell = kit::toolbar_button("alerts", &icons::BELL, &label, |s: &mut State| s.menu = Some(Menu::Alerts));
            let indicator = (alerts > 0).then(|| {
                el().key("alert-indicator").size(8.0, 8.0).radius(4.0).fill(kit::primary()).absolute(18.0, 6.0).inert().a11y_hidden()
            });
            controls = controls.child(bell.children(indicator)).child(create.button(state));
        }
        controls = controls.child(kit::toolbar_button("dashboard", &icons::OPEN, "Open dashboard", open_dashboard));
        super::moves::reveal(head.child(controls))
    })
}

pub fn tabs(tab: Tab, footer: bool) -> El {
    let (key, entries) = if footer { ("utilities", &TABS[2..]) } else { ("segments", &TABS[..2]) };
    let selected = entries.iter().position(|(t, ..)| *t == tab);
    rune::memo(key, selected, || {
        let bar = tab_bar(entries, selected, footer);
        super::moves::reveal(if footer { bar.frame_motion(super::moves::ease()) } else { bar })
    })
}

fn tab_bar(entries: &[(Tab, &'static str, &'static str)], current: Option<usize>, footer: bool) -> El {
    let tools = [&icons::KEY, &icons::DEVICES, &icons::SETTINGS];
    let width = (super::SIZE.0 - 28.0) / entries.len() as f32;
    let height = if footer { 34.0 } else { 32.0 };
    let mut bar = row().role(if footer { "group" } else { "tablist" }).focus_group().focus_group_axis(FocusGroupAxis::Horizontal);
    if let Some(i) = current {
        bar = bar.child(
            el().key(if footer { "tool-current" } else { "tab-current" })
                .size(width, height)
                .radius(height / 2.0)
                .fill(if footer { kit::accent() } else { kit::selected() })
                .absolute(i as f32 * width, 0.0)
                .frame_motion(super::moves::ease()),
        );
    }
    for (i, &(tab, key, label)) in entries.iter().enumerate() {
        let selected = current == Some(i);
        let mut item = row()
            .key(key)
            .role(if footer { "button" } else { "tab" })
            .label(label)
            .a11y_selected(selected)
            .size(width, height)
            .center()
            .radius(height / 2.0)
            .focusable(true)
            .focus_ring(2.0, 0.0, kit::primary())
            .cursor(Cursor::Pointer)
            .on_press(move |state: &mut State, tx: &mut Tx| {
                tx.motion_curve(super::moves::ease());
                if footer && state.tab == tab {
                    state.return_home(tx);
                    return;
                }
                if state.tab != tab {
                    state.show_tab(tab);
                    if footer { tx.focus_when_shown("admin-back", false) } else { state.restore_scroll(tx) }
                }
            });
        if !selected {
            item = item.hover_fill(kit::muted());
        }
        item = if footer {
            let (style, color) = if selected { (kit::SMALL_STRONG, kit::primary()) } else { (SMALL, kit::muted_text()) };
            item.gap(6.0).child(glyph(tools[i], 16.0, color)).child(say(label, style, color))
        } else {
            item.child(say(label, if selected { STRONG } else { BODY }, kit::foreground()))
        };
        bar = bar.child(item);
    }
    if footer {
        col().px(14.0).py(5.0).border_sides([1.0, 0.0, 0.0, 0.0], kit::line()).child(bar)
    } else {
        col().px(11.0).pb(4.0).child(col().padding(3.0).radius(19.0).fill(kit::accent()).child(bar))
    }
}
