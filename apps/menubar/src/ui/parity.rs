use super::tests::{focus, press, sample, settle};
use super::*;
use crate::format::now_ms;
use crate::model::{BudgetLevel, SessionState, VmState};
use rune::{ElementInfo, Env, Key, Runtime, SystemMaterial};

impl State {
    fn sample_data(&mut self) -> &mut crate::model::Overview {
        self.servers[0].overview.as_mut().unwrap()
    }
}

fn load_scene(name: &str) -> fn(&mut State) {
    crate::scenes::ALL.iter().find(|(key, _)| *key == name).unwrap().1
}

fn update(panel: &mut Runtime<State>, change: impl FnOnce(&mut State, &mut Tx)) {
    panel.update(change);
    settle(panel);
}

fn by_key<'a>(parts: &'a [ElementInfo], key: &str) -> &'a ElementInfo {
    parts.iter().find(|part| part.key.as_deref() == Some(key)).unwrap_or_else(|| panic!("Missing {key}"))
}

fn element(panel: &Runtime<State>, key: &str) -> ElementInfo {
    panel.elements().into_iter().find(|part| part.key.as_deref() == Some(key)).unwrap_or_else(|| panic!("Missing {key}"))
}

fn activate_all(panel: &mut Runtime<State>, keys: &[&'static str]) {
    for key in keys {
        activate(panel, key);
    }
}

fn keys(panel: &Runtime<State>, expected: &[&str]) {
    let parts = panel.elements();
    for key in expected {
        by_key(&parts, key);
    }
}

fn begin_press(panel: &mut Runtime<State>, key: &'static str) {
    keys(panel, &[key]);
    update(panel, |_, tx| tx.focus(key, true));
    assert_eq!(focus(panel).as_deref(), Some(key));
    panel.key(rune::KeyEvent { key: Key::Enter, mods: Default::default() });
}

fn activate(panel: &mut Runtime<State>, key: &'static str) {
    begin_press(panel, key);
    settle(panel);
}

fn text(panel: &Runtime<State>, expected: &str) -> bool {
    panel.elements().iter().any(|part| part.text.as_deref() == Some(expected))
}

#[test]
fn glass_tracks_the_whole_panel_and_respects_reduce_transparency() {
    for dark in [true, false] {
        let mut panel = Runtime::new(State::new(None), view, SIZE, Env::new(dark, 2.0));
        panel.set_max_native_materials(MATERIAL_LIMIT);
        for (name, scene) in crate::scenes::ALL {
            let mut state = State::new(None);
            scene(&mut state);
            panel.update(move |s, tx| {
                tx.instant();
                *s = state;
            });
            panel.set_system_reduced_transparency(false);
            settle(&mut panel);
            let parts = panel.elements();
            let draw = panel.system_materials();
            assert!(!parts.iter().any(|p| p.material_fallback), "{name}");
            assert!(draw.iter().all(|d| d.material == SystemMaterial::Glass && d.continuous));
            let mut count = 0;
            for part in &parts {
                let key = part.key.as_deref().unwrap_or_default();
                let radius = match key {
                    "panel" => RADIUS,
                    "menu" | "dashboard" | "new-vm" | "alerts" | "vm-back" | "admin-back" => 16.0,
                    "address-field" | "password-field" => 17.0,
                    "confirm" => 18.0,
                    key if matches!(part.role, "status" | "alert") && key.starts_with("toast-") => 16.0,
                    _ => continue,
                };
                let scale = panel.window_scale();
                let covered = draw.iter().any(|d| {
                    d.radius == radius * scale && d.rect.iter().zip(part.rect).all(|(pixel, point)| (pixel - point * scale).abs() <= 1.0)
                });
                assert!(covered, "{name}: missing glass on {key} {:?}", part.rect);
                // Fields always have an outline, red only when what was typed is wrong. Nothing else on glass has one.
                let invalid = match key {
                    "address-field" => Some(panel.state.address_error.is_some()),
                    "password-field" => Some(matches!(panel.state.server().status, Status::SignedOut(Some(_)))),
                    _ => None,
                };
                assert_eq!(part.border_color.map(|color| color == kit::destructive()), invalid, "{name}: unexpected outline on {key}");
                if matches!(key, "menu" | "confirm") {
                    assert!(part.backdrop_blur > 0.0, "{name}: content behind {key} must be blurred");
                }
                count += 1;
            }
            assert!(count > 0);
            assert_eq!(draw.len(), count, "{name}");
            assert!(!panel.animating());
            panel.set_system_reduced_transparency(true);
            settle(&mut panel);
            assert!(panel.system_materials().is_empty(), "{name}");
            assert!(panel.elements().iter().all(|part| part.backdrop_blur == 0.0));
        }
    }
}

#[test]
fn offline_deployment_picker_clears_the_heading_and_preserves_the_address() {
    let mut state = State::new(None);
    state.servers[0].status = Status::Offline(String::new());
    let mut panel = Runtime::new(state, |s, cx| col().child(view(s, cx)), SIZE, Env::new(true, 2.0));
    settle(&mut panel);
    assert!(element(&panel, "connect").disabled);
    update(&mut panel, |s, _| s.fields.address.text = "dev.example".into());
    assert!(!element(&panel, "connect").disabled);
    activate(&mut panel, "servers");
    let parts = panel.elements();
    let menu = by_key(&parts, "menu");
    let heading = parts.iter().find(|e| e.text.as_deref() == Some("Connect to VM Bridge")).unwrap();
    assert!(menu.rect[1] + menu.rect[3] + 6.0 <= heading.rect[1], "{:?} {:?}", menu.rect, heading.rect);
    press(&mut panel, Key::Escape);
    assert!(panel.state.menu.is_none());
    assert_eq!(panel.state.fields.address.text, "dev.example");
    activate_all(&mut panel, &["servers", "server-add"]);
    keys(&panel, &["address", "connect", "adding-cancel"]);
    activate(&mut panel, "servers");
    let parts = panel.elements();
    let menu = by_key(&parts, "menu");
    let heading = parts.iter().find(|e| e.text.as_deref() == Some("Connect a deployment")).unwrap();
    assert!(menu.rect[1] + menu.rect[3] + 6.0 <= heading.rect[1]);
    press(&mut panel, Key::Escape);
    activate(&mut panel, "adding-cancel");
    assert!(!panel.state.adding);
}

#[test]
fn transitions_settle_with_and_without_reduce_motion() {
    for reduced in [false, true] {
        let mut panel = sample(Tab::Vms);
        panel.set_system_reduced_motion(reduced);
        settle(&mut panel);
        for key in ["tab-sessions", "tab-vms", "vm-vm1", "vm-details", "vm-back", "tab-settings", "admin-back"] {
            activate(&mut panel, key);
            assert!(!panel.animating(), "{key} still drawing");
            assert_eq!(panel.reduced_motion(), reduced);
        }
    }
}

#[test]
fn changing_pages_and_dismissing_notices_never_draw_two_copies() {
    let mut panel = sample(Tab::Vms);
    let live = load_scene("vms");
    update(&mut panel, |s, _| live(s));
    for key in ["dismiss-vm4", "tab-sessions", "tab-vms", "vm-vm1", "vm-details", "vm-back", "tab-settings", "admin-back"] {
        begin_press(&mut panel, key);
        for _ in 0..18 {
            panel.frame(1.0 / 60.0);
            let parts = panel.elements();
            let layer = |name: &str| parts.iter().find(|p| p.key.as_deref() == Some(name) && !p.exiting);
            let page = layer("page-content").or_else(|| layer("page-vm1")).unwrap();
            assert!(page.opacity >= 0.5, "{key} briefly blanked the page");
            if let Some(footer) = layer("utilities") {
                let viewport = layer("viewport").unwrap();
                assert!(viewport.clips && viewport.rect[1] + viewport.rect[3] <= footer.rect[1] + 0.5, "{key} overlapped the footer");
            }
            let outgoing = [
                "toolbar",
                "segments",
                "utilities",
                "subhead",
                "page-content",
                "vm-vm1",
                "notice-vm4",
                "vms-page",
                "sessions-page",
                "page-vm1",
            ];
            for part in parts.iter().filter(|p| p.exiting && p.opacity > 0.01) {
                assert!(!part.key.as_deref().is_some_and(|k| outgoing.contains(&k)), "{key} left {:?} on screen", part.key);
            }
            if key == "dismiss-vm4" {
                let mut rows = parts.iter().filter(|p| p.key.as_deref() == Some("vm-vm1"));
                assert_eq!(rows.next().unwrap().opacity, 1.0);
                assert!(rows.next().is_none());
            }
        }
    }
}

#[test]
fn disclosure_opens_and_closes_without_bounce_or_lingering_frames() {
    check_disclosure(sample(Tab::Vms), "vm-vm1", "unit-vm1");
    let mut panel = long_list(Tab::Vms);
    update(&mut panel, |_, tx| tx.scroll_key_to("unit-box-42", 120.0));
    check_disclosure(panel, "vm-box-42", "unit-box-42");
}

fn check_disclosure(mut panel: Runtime<State>, key: &'static str, unit: &'static str) {
    let height = |panel: &Runtime<State>| element(panel, unit).rect[3];
    for reduced in [false, true] {
        panel.set_system_reduced_motion(reduced);
        settle(&mut panel);
        let collapsed = height(&panel);
        for expanding in [true, false] {
            let mut previous = height(&panel);
            begin_press(&mut panel, key);
            let mut steps = 0;
            for _ in 0..36 {
                panel.frame(1.0 / 60.0);
                let current = height(&panel);
                if (current - previous).abs() > 0.1 {
                    assert_eq!(current > previous, expanding, "{previous} -> {current}");
                    steps += 1;
                }
                previous = current;
            }
            let row = element(&panel, key);
            assert_eq!(row.expanded, Some(expanding));
            assert_eq!(height(&panel) > collapsed, expanding);
            assert_eq!(steps > 1, !reduced, "{steps} layout steps, reduce motion {reduced}");
            settle(&mut panel);
            assert_eq!(height(&panel), previous);
        }
    }
}

#[test]
fn both_primary_views_keep_management_and_their_return_destination() {
    for home in [Tab::Vms, Tab::Sessions] {
        let mut panel = sample(Tab::Vms);
        if home == Tab::Sessions {
            activate(&mut panel, "tab-sessions")
        }
        for (tab, key, _) in &TABS[2..] {
            keys(
                &panel,
                &["usage", "servers", "dashboard", "new-vm", "tab-vms", "tab-sessions", "tab-devices", "tab-settings", "tab-secrets"],
            );
            assert_eq!(panel.elements().iter().filter(|p| p.role == "tab").count(), 2);
            activate(&mut panel, key);
            assert_eq!(panel.state.tab, *tab);
            keys(&panel, &["admin-back"]);
            let heading = element(&panel, "admin-title");
            assert!((heading.rect[0] + heading.rect[2] / 2.0 - SIZE.0 / 2.0).abs() <= 0.5);
            match tab {
                Tab::Settings => keys(
                    &panel,
                    &[
                        "default-provider",
                        "idle-less-instabox",
                        "idle-more-instabox",
                        "budget",
                        "budget-save",
                        "budget-stop",
                        "notifications",
                        "login-item",
                        "auto-update",
                        "update",
                        "sign-out",
                        "quit",
                    ],
                ),
                Tab::Secrets => keys(&panel, &["env-add", "env-change-DATABASE_URL", "env-remove-DATABASE_URL", "use-a3"]),
                Tab::Devices => keys(&panel, &["pair", "device-remove-c1", "device-remove-c2"]),
                _ => unreachable!(),
            }
            assert_eq!(navigation::back_label(&panel.state), TABS[home as usize].2);
            if *tab == Tab::Devices {
                press(&mut panel, Key::Escape)
            } else {
                activate(&mut panel, "admin-back")
            }
            assert_eq!(panel.state.tab, home);
        }
    }
}

#[test]
fn expanding_preserves_all_projects_agents_and_power_controls() {
    let mut panel = sample(Tab::Vms);
    for label in ["vmbridge", "Working", "Review", "quiet-fern · 4 vCPU, 16 GB", "Capy FERN01"] {
        assert!(text(&panel, label), "{label}")
    }
    assert!(panel.elements().iter().any(|e| e.label.as_deref().is_some_and(|label| label.contains("2 open sessions"))));
    for label in ["Claude", "Codex", "OpenCode"] {
        assert!(panel.elements().iter().any(|e| e.label.as_deref() == Some(label)), "{label}")
    }
    activate(&mut panel, "vm-vm1");
    keys(&panel, &["expanded-vm1", "vm-details", "vm-sleep"]);
    for label in ["VM 1 of 2", "2 open", "Fix the login page redirect", "Build the menu bar app for macOS"] {
        assert!(text(&panel, label), "{label}")
    }
    activate(&mut panel, "vm-details");
    keys(&panel, &["vm-back", "vm-sleep", "vm-delete", "session-t1", "session-t2", "pull-t2"]);
    for label in ["Memory", "Memory pressure", "CPU", "Disk", "Repositories", "Last activity", "Created", "Provider", "Sessions"] {
        assert!(text(&panel, label), "{label}")
    }
    activate(&mut panel, "vm-delete");
    assert_eq!(panel.state.confirm.as_ref().unwrap().action, "Delete");
    press(&mut panel, Key::Escape);
    assert!(panel.state.confirm.is_none());
    press(&mut panel, Key::Escape);
    assert_eq!(panel.state.expanded.as_deref(), Some("vm1"));
    assert_eq!(focus(&panel).as_deref(), Some("vm-vm1"));
    press(&mut panel, Key::Escape);
    assert!(panel.state.expanded.is_none());
    activate(&mut panel, "vm-vm3");
    keys(&panel, &["vm-wake", "vm-details"]);
    assert!(!panel.elements().iter().any(|e| e.key.as_deref() == Some("vm-sleep")));
}

#[test]
fn sleeping_rows_keep_the_count_when_agent_summaries_are_hidden() {
    let mut panel = sample(Tab::Vms);
    update(&mut panel, |s, _| s.sample_data().vms[0].state = VmState::Sleeping);
    assert!(text(&panel, "+1 repo · 2 open"));
    assert!(!text(&panel, "Review"));
    activate(&mut panel, "vm-vm1");
    assert!(text(&panel, "Review") && text(&panel, "Working"));
    keys(&panel, &["vm-wake", "vm-details"]);
}

#[test]
fn open_counts_do_not_conflate_archived_idle_and_working_sessions() {
    let mut panel = sample(Tab::Vms);
    update(&mut panel, |s, _| {
        let overview = s.sample_data();
        overview.vms.truncate(1);
        let vm = &mut overview.vms[0];
        vm.sessions[0].put_away = true;
        vm.sessions[1].activity.state = SessionState::Idle;
        vm.state = VmState::Ready;
    });
    assert!(text(&panel, "Idle"));
    assert!(!text(&panel, "2 open") && !text(&panel, "Working"));
    activate(&mut panel, "tab-sessions");
    keys(&panel, &["session-t1", "session-t2", "pull-t2"]);
    activate(&mut panel, "session-t2");
    assert_eq!(panel.state.vm.as_deref(), Some("vm1"));
    activate(&mut panel, "vm-back");
    assert_eq!(panel.state.tab, Tab::Sessions);
    keys(&panel, &["session-t1", "session-t2"]);
    assert_eq!(focus(&panel).as_deref(), Some("session-t2"));
}

fn answer_paste(panel: &mut Runtime<State>, copied: &str) {
    let requests = panel.take_clipboard_read_requests();
    assert_eq!(requests.len(), 1);
    assert!(panel.complete_clipboard_read(requests[0].id, rune::ClipboardContent::new(copied)));
    settle(panel);
}

#[test]
fn paste_buttons_keep_values_exact_and_refuse_what_the_field_would_change() {
    let mut panel = sample(Tab::Secrets);
    let typed = |panel: &Runtime<State>| (panel.state.fields.env_name.text.clone(), panel.state.fields.env_value.text.clone());
    let pair = |name: &str, value: &str| (name.to_owned(), value.to_owned());
    activate_all(&mut panel, &["env-add", "env-value-paste"]);
    answer_paste(&mut panel, " spaced value \r\n");
    assert_eq!(typed(&panel), pair("", " spaced value "));
    activate(&mut panel, "env-name-paste");
    answer_paste(&mut panel, "export\tTOKEN=\"a b\"\n");
    assert_eq!(typed(&panel), pair("TOKEN", "a b"));
    for copied in ["first\nsecond", " \n"] {
        activate_all(&mut panel, &["env-cancel", "env-add", "env-value-paste"]);
        answer_paste(&mut panel, copied);
        assert_eq!(typed(&panel), pair("", ""));
        assert!(panel.state.toast.is_some());
    }
}

#[test]
fn a_late_paste_does_not_fill_another_form() {
    let mut panel = sample(Tab::Secrets);
    activate_all(&mut panel, &["env-add", "env-value-paste", "env-cancel", "env-change-DATABASE_URL"]);
    answer_paste(&mut panel, "secret");
    assert!(panel.state.fields.env_value.text.is_empty());

    activate(&mut panel, "env-value-paste");
    update(&mut panel, |s, _| {
        s.servers.push(crate::state::Server::new("https://other.example".into()));
        s.show_server(1);
        s.open_env_form(Some("DATABASE_URL".into()));
    });
    answer_paste(&mut panel, "secret");
    assert!(panel.state.fields.env_value.text.is_empty());
}

#[test]
fn usage_and_alerts_lead_to_their_controls_and_back() {
    let mut panel = sample(Tab::Vms);
    activate(&mut panel, "usage");
    assert!(text(&panel, "3 of 6 awake"));
    assert!(text(&panel, "$18.42 of $50.00"));
    activate(&mut panel, "usage-budget");
    assert_eq!(panel.state.tab, Tab::Settings);
    keys(&panel, &["budget", "budget-save"]);
    press(&mut panel, Key::Escape);
    activate_all(&mut panel, &["alerts", "highlight-session-t2"]);
    assert_eq!(panel.state.vm.as_deref(), Some("vm1"));
    assert_eq!(navigation::back_label(&panel.state), "Alerts");
    assert_eq!(focus(&panel).as_deref(), Some("vm-page"));
    activate(&mut panel, "vm-back");
    assert_eq!(panel.state.menu, Some(Menu::Alerts));
    press(&mut panel, Key::Escape);
    assert_eq!(panel.state.menu, None);
}

#[test]
fn long_server_names_and_alerts_leave_the_toolbar_accessible() {
    let mut panel = sample(Tab::Vms);
    for status in [Status::Online, Status::Offline("Unavailable".into())] {
        update(&mut panel, move |s, _| {
            let server = &mut s.servers[0];
            server.origin = "https://very-long-host-name-for-testing.example.com".into();
            server.status = status;
            let budget = &mut server.overview.as_mut().unwrap().budget;
            budget.level = BudgetLevel::Over;
            budget.monthly_usd = Some(10.0);
        });
        let parts = panel.elements();
        for key in ["usage", "servers", "alerts", "new-vm", "dashboard"] {
            let [x, _, w, _] = by_key(&parts, key).rect;
            assert!(x >= 0.0 && w >= 24.0 && x + w <= SIZE.0, "{key}: x={x}, w={w}");
        }
    }
}

#[test]
fn release_and_management_removals_keep_confirmation() {
    let mut panel = sample(Tab::Vms);
    update(&mut panel, |s, _| {
        let vm = &mut s.sample_data().vms[0];
        vm.provider = "ssh".into();
        vm.existing_machine = true;
        s.show_vm("vm1".into());
    });
    activate(&mut panel, "vm-delete");
    assert_eq!(panel.state.confirm.as_ref().unwrap().action, "Release");
    press(&mut panel, Key::Escape);
    press(&mut panel, Key::Escape);
    for (key, remove) in [("tab-secrets", "env-remove-DATABASE_URL"), ("tab-devices", "device-remove-c1")] {
        activate(&mut panel, key);
        activate(&mut panel, remove);
        keys(&panel, &["confirm-go", "confirm-cancel"]);
        activate(&mut panel, "confirm-cancel");
        assert!(panel.state.confirm.is_none());
        press(&mut panel, Key::Escape);
    }
}

#[test]
fn a_building_provider_is_listed_but_cannot_start_a_vm() {
    let mut panel = sample(Tab::Vms);
    activate(&mut panel, "new-vm");
    keys(&panel, &["provider-instabox", "provider-boat", "provider-aws", "close-menu"]);
    assert!(text(&panel, "Setting up"));
    let aws = element(&panel, "provider-aws");
    assert!(aws.disabled && !aws.focusable);
    activate(&mut panel, "close-menu");
    assert!(panel.state.menu.is_none());
    update(&mut panel, |s, _| {
        let overview = s.sample_data();
        for p in &mut overview.providers {
            p.setup.state = "building".into();
        }
    });
    assert!(element(&panel, "new-vm").disabled);
}

#[test]
fn updates_keep_every_install_route_and_blocked_notification_guidance() {
    let mut panel = sample(Tab::Settings);
    for (how, button) in [("command", "update-copy"), ("manual", "update-how"), ("dashboard", "update")] {
        update(&mut panel, move |s, _| {
            s.permission = rune_notify::Permission::Denied;
            let bridge = &mut s.sample_data().bridge;
            bridge.temporary_address = true;
            let update = bridge.update.as_mut().unwrap();
            update.how = how.into();
            update.error = Some("Could not update".into());
        });
        keys(&panel, &[button, "auto-update"]);
        assert!(text(&panel, "Blocked in System Settings"));
        if how == "dashboard" {
            assert!(text(&panel, "Try again"));
        }
    }
    update(&mut panel, |s, _| s.sample_data().bridge.update = None);
    keys(&panel, &["update-check"]);
}

#[test]
fn secret_forms_and_pairing_keep_their_own_exit() {
    let mut panel = sample(Tab::Secrets);
    activate(&mut panel, "env-add");
    keys(&panel, &["env-name", "env-value", "env-save", "env-cancel"]);
    assert_eq!(navigation::back_label(&panel.state), "Secrets");
    activate(&mut panel, "admin-back");
    assert!(panel.state.env_form.is_none());
    activate(&mut panel, "env-change-DATABASE_URL");
    keys(&panel, &["env-save", "env-value"]);
    press(&mut panel, Key::Escape);
    assert!(panel.state.env_form.is_none());
    update(&mut panel, |s, _| {
        s.show_tab(Tab::Devices);
        s.pairing = Some(crate::model::PairingUrl {
            kind: "tailscale-https".into(),
            label: "Sample".into(),
            url: "https://example.invalid/pair#token=example".into(),
        });
    });
    keys(&panel, &["pairing-copy", "pairing-connect", "pairing-done"]);
    activate(&mut panel, "pairing-done");
    assert!(panel.state.pairing.is_none());
    keys(&panel, &["pair"]);
}

#[test]
fn changing_deployments_clears_the_previous_expansion_and_scroll() {
    let mut panel = sample(Tab::Vms);
    activate(&mut panel, "vm-vm1");
    update(&mut panel, |s, _| {
        s.servers.push(crate::state::Server::new("https://test.example".into()));
        s.sessions_at = 85.0;
    });
    activate(&mut panel, "servers");
    keys(&panel, &["server-0", "server-1", "server-add"]);
    activate(&mut panel, "server-1");
    assert_eq!(panel.state.current, 1);
    assert_eq!(panel.state.sessions_at, 0.0);
    assert!(panel.state.expanded.is_none() && panel.state.vm.is_none() && panel.state.menu.is_none());
}

#[test]
fn hardware_warnings_have_priority_and_sleep_time_remains_in_details() {
    let mut panel = sample(Tab::Vms);
    update(&mut panel, |s, _| {
        let vm = &mut s.sample_data().vms[0];
        vm.stats.as_mut().unwrap().high_memory = true;
        vm.sleeps_at = Some(now_ms() + 300_000);
    });
    assert!(text(&panel, "High memory"));
    assert!(text(&panel, "Review"));
    activate_all(&mut panel, &["vm-vm1", "vm-details"]);
    assert!(text(&panel, "In 5 min"));
    assert!(text(&panel, "Memory pressure"));
}

#[test]
fn a_removed_vm_drops_its_alert_history_and_destructive_prompt() {
    let mut panel = sample(Tab::Vms);
    for key in ["alerts", "highlight-session-t2", "vm-delete"] {
        activate(&mut panel, key);
    }
    panel.update_if(|s, tx| s.receive(s.server().id, crate::link::Event::Overview(Box::default()), tx));
    settle(&mut panel);
    assert!(panel.state.confirm.is_none() && panel.state.vm.is_none());
    activate(&mut panel, "tab-settings");
    assert_eq!(navigation::back_label(&panel.state), "VMs");
    activate(&mut panel, "admin-back");
    assert!(panel.state.menu.is_none());
}

#[test]
fn losing_the_connection_identity_dismisses_private_views_and_actions() {
    for path in [&["usage"][..], &["alerts"], &["new-vm"], &["alerts", "highlight-session-t2", "vm-delete"], &["tab-secrets", "env-add"]] {
        let mut panel = sample(Tab::Vms);
        for key in path {
            activate(&mut panel, key);
        }
        update(&mut panel, |s, tx| {
            s.revealed.insert("example".into());
            s.fields.env_value.text = "example".into();
            s.receive(s.server().id, crate::link::Event::SignedOut(None), tx);
        });
        let state = &panel.state;
        assert!(state.vm.is_none() && state.expanded.is_none() && state.env_form.is_none());
        assert!(state.menu.is_none() && state.confirm.is_none());
        assert!(state.revealed.is_empty() && state.fields.env_value.text.is_empty());
        keys(&panel, &["password", "sign-in", "quit"]);
        assert!(!panel.elements().iter().any(|p| p.key.as_deref() == Some("confirm-go")));
    }
}

#[test]
fn a_short_panel_keeps_login_errors_and_actions_in_reach() {
    for room in [320.0, 360.0] {
        let mut state = State::new(None);
        state.room = room;
        state.servers[0].origin = "http://bridge.example.com".into();
        state.servers[0].status = Status::SignedOut(Some("Wrong password".into()));
        let mut panel = Runtime::new(state, view, SIZE, Env::new(false, 2.0));
        settle(&mut panel);
        assert!(text(&panel, "Wrong password"));
        for key in ["password", "sign-in", "remove", "quit"] {
            let [_, y, _, h] = element(&panel, key).rect;
            assert!(y >= 49.0 && y + h <= room, "{key} at {y} to {} in {room}", y + h);
        }
    }
}

#[test]
fn utilities_stay_at_the_bottom_of_short_lists() {
    let mut panel = sample(Tab::Vms);
    update(&mut panel, |s, _| s.servers[0].overview = Some(Default::default()));
    let elements = panel.elements();
    let rect = |key| by_key(&elements, key).rect;
    let [_, top, _, height] = rect("utilities");
    assert_eq!(top + height, rect("panel")[3]);
}

#[test]
fn long_confirmations_keep_both_decisions_visible() {
    let mut state = State::new(None);
    let show = load_scene("short-confirm");
    show(&mut state);
    let mut panel = Runtime::new(state, view, SIZE, Env::new(true, 2.0));
    settle(&mut panel);
    let parts = panel.elements();
    let rect = |key| by_key(&parts, key).rect;
    for key in ["confirm", "confirm-cancel", "confirm-go"] {
        let [_, y, _, h] = rect(key);
        assert!(y >= 0.0 && y + h <= panel.state.room, "{key} {y} {h}");
    }
    let [_, top, _, height] = rect("confirm-message");
    assert!(height > 60.0 && top + height <= rect("confirm-cancel")[1]);
    assert_eq!(focus(&panel).as_deref(), Some("confirm-cancel"));
    update(&mut panel, |_, tx| tx.focus("confirm-message", true));
    press(&mut panel, Key::Down);
    let header = panel.elements().into_iter().find(|e| e.text.as_deref() == Some(&panel.state.confirm.as_ref().unwrap().title)).unwrap();
    assert!(header.rect[1] < top);
    activate(&mut panel, "confirm-cancel");
    assert!(panel.state.confirm.is_none());
}

#[test]
fn every_screen_passes_the_accessibility_audit() {
    let mut found = std::collections::BTreeSet::new();
    for (name, scene) in crate::scenes::ALL {
        for (dark, contrast) in [(true, false), (false, false), (true, true), (false, true)] {
            let mut state = State::new(None);
            scene(&mut state);
            let mut panel = Runtime::new(state, |s, cx| col().child(view(s, cx)), SIZE, Env::new(dark, 2.0));
            panel.set_system_reduced_transparency(true);
            panel.set_system_increased_contrast(contrast);
            settle(&mut panel);
            // Contrast is left out: the audit mixes see-through fills differently from how they are drawn.
            for issue in panel.a11y_audit_with(&rune::A11yAuditOptions::new()) {
                // These rows say everything they show, in the order that makes sense aloud.
                let row = issue.key.as_deref().is_some_and(|key| key.starts_with("vm-") || key.starts_with("session-"));
                if row && issue.rule.as_str() == "label-in-name-mismatch" {
                    continue;
                }
                found.insert(format!("{} {:?} dark={dark} contrast={contrast} {name}: {}", issue.rule.as_str(), issue.key, issue.detail));
            }
        }
    }
    assert!(found.is_empty(), "{}", found.into_iter().collect::<Vec<_>>().join("\n"));
}

#[test]
fn a_long_page_scrolls_to_both_ends_with_clicks_alone() {
    let mut panel = sample(Tab::Settings);
    assert!(element(&panel, "page-up").disabled && !element(&panel, "page-down").disabled);
    let mut presses = 0;
    while !element(&panel, "page-down").disabled {
        activate(&mut panel, "page-down");
        presses += 1;
        assert!(presses < 10);
    }
    let parts = panel.elements();
    let (last, bar) = (by_key(&parts, "sign-out").rect, by_key(&parts, "pager").rect);
    assert!(last[1] + last[3] <= bar[1], "{last:?} {bar:?}");
    for _ in 0..presses {
        activate(&mut panel, "page-up");
    }
    assert!(element(&panel, "page-up").disabled);
    activate(&mut panel, "tab-devices");
    assert!(panel.elements().iter().all(|part| part.key.as_deref() != Some("pager")), "Devices fits");
    update(&mut panel, |s, _| s.show_vm("vm1".into()));
    settle(&mut panel);
    activate(&mut panel, "page-down");
    assert!(!element(&panel, "page-up").disabled, "a VM's own page scrolls the same way");
}

#[test]
fn slips_do_not_sign_out_or_remove_the_budget() {
    let mut panel = sample(Tab::Settings);
    assert!(element(&panel, "budget-save").disabled);
    update(&mut panel, |s, _| s.save_budget());
    assert!(panel.state.recorded_calls.is_empty());
    activate_all(&mut panel, &["budget-more", "budget-more", "budget-less"]);
    assert_eq!(panel.state.fields.budget.text, "60");
    update(&mut panel, |_, tx| tx.scroll_key_to("vm-bridge", 0.0));
    activate_all(&mut panel, &["sign-out", "confirm-cancel"]);
    assert!(panel.state.overview().is_some());
    activate_all(&mut panel, &["sign-out", "confirm-go"]);
    assert!(matches!(panel.state.server().status, Status::SignedOut(_)));
}

#[test]
fn feedback_leaves_the_last_settings_actions_accessible() {
    let mut panel = sample(Tab::Settings);
    update(&mut panel, |s, tx| {
        s.say("Budget saved", false);
        tx.scroll_key_to("vm-bridge", 0.0);
    });
    let parts = panel.elements();
    let rect = |key| by_key(&parts, key).rect;
    let [_, top, _, height] = rect("sign-out");
    let [_, toast, _, bar] = rect("toast-place");
    assert!(top + height <= toast && toast + bar <= rect("utilities")[1], "{top} {height} {toast} {bar} {:?}", rect("utilities"));
}

mod requests {
    use super::*;
    use serde_json::{Value, json};
    use ureq::http::Method;

    fn dispatch(panel: &mut Runtime<State>, keys: &[&'static str], method: Method, path: &str, body: Option<Value>) {
        for key in keys {
            assert!(panel.state.recorded_calls.is_empty(), "Unexpected request before {key}");
            activate(panel, key);
        }
        let calls = std::mem::take(&mut panel.state.recorded_calls);
        let [call] = calls.as_slice() else { panic!("Expected one request for {keys:?}, got {}", calls.len()) };
        assert_eq!(call.method, method, "{keys:?}");
        assert_eq!(call.path, path, "{keys:?}");
        assert_eq!(call.body, body, "{keys:?}");
    }

    #[test]
    fn creation_power_and_removal_target_the_chosen_vm() {
        let mut panel = sample(Tab::Vms);
        dispatch(&mut panel, &["new-vm", "provider-boat"], Method::POST, "/vms", Some(json!({"provider": "boat"})));
        dispatch(&mut panel, &["vm-vm1", "vm-sleep"], Method::POST, "/vms/vm1/sleep", Some(json!({})));
        dispatch(&mut panel, &["vm-vm3", "vm-wake"], Method::POST, "/vms/vm3/wake", Some(json!({})));
        dispatch(&mut panel, &["vm-details", "vm-wake"], Method::POST, "/vms/vm3/wake", Some(json!({})));
        activate_all(&mut panel, &["vm-delete", "confirm-cancel"]);
        dispatch(&mut panel, &["vm-delete", "confirm-go"], Method::DELETE, "/vms/vm3", None);
        activate(&mut panel, "vm-back");
        update(&mut panel, |s, _| s.sample_data().providers.truncate(1));
        dispatch(&mut panel, &["new-vm"], Method::POST, "/vms", Some(json!({"provider":"instabox"})));
    }

    #[test]
    fn power_controls_follow_the_live_machine_lifecycle() {
        let mut panel = sample(Tab::Vms);
        let change_vm = |panel: &mut Runtime<State>, fields: Value| {
            panel.update(move |s, _| {
                let vm = &mut s.sample_data().vms[0];
                *vm = serde_json::from_value(fields).unwrap();
                vm.id = "vm1".into();
            });
            settle(panel);
        };
        change_vm(&mut panel, json!({"state":"error","sandboxId":null}));
        dispatch(&mut panel, &["vm-vm1", "vm-create"], Method::POST, "/vms/vm1/create", Some(json!({})));
        assert!(!panel.elements().iter().any(|p| matches!(p.key.as_deref(), Some("vm-sleep" | "vm-wake"))));
        dispatch(&mut panel, &["vm-details", "vm-create"], Method::POST, "/vms/vm1/create", Some(json!({})));
        change_vm(&mut panel, json!({"state":"busy","sleepWhenDone":true}));
        dispatch(&mut panel, &["vm-cancel-sleep"], Method::DELETE, "/vms/vm1/sleep", None);
        activate(&mut panel, "vm-back");
        if panel.state.expanded.is_none() {
            activate(&mut panel, "vm-vm1");
        }
        dispatch(&mut panel, &["vm-cancel-sleep"], Method::DELETE, "/vms/vm1/sleep", None);
        activate(&mut panel, "vm-details");
        for fields in [
            json!({"state":"sleeping","movedTo":"another"}),
            json!({"state":"sleeping","distrusted":{"at":123}}),
            json!({"state":"starting","movingFrom":"another"}),
            json!({"state":"ready","move":{"step":"copying"}}),
        ] {
            change_vm(&mut panel, fields);
            assert!(!panel.elements().iter().any(|p| matches!(p.key.as_deref(), Some("vm-sleep" | "vm-wake" | "vm-create"))));
        }
        panel.update(|s, _| {
            let source = &mut s.sample_data().vms[1];
            source.name = "another".into();
            source.r#move = Some(crate::model::VmMove { step: "failed".into(), ..Default::default() });
        });
        change_vm(&mut panel, json!({"state":"error","movingFrom":"another"}));
        assert!(!panel.elements().iter().any(|p| matches!(p.key.as_deref(), Some("vm-create" | "vm-wake"))));
        dispatch(&mut panel, &["vm-delete", "confirm-go"], Method::DELETE, "/vms/vm1", None);
        for (fields, warning) in [
            (json!({"move":{"step":"failed"},"workflows":["check","ship"]}), "T3 workflows (check and ship)"),
            (json!({"movedTo":"another"}), "Everything in /workspace moved to another"),
            (json!({"existingMachine":true,"distrusted":{"at":123}}), "take it off your list in Accounts first"),
        ] {
            change_vm(&mut panel, fields);
            activate(&mut panel, "vm-delete");
            assert!(panel.state.confirm.as_ref().unwrap().text.contains(warning));
            activate(&mut panel, "confirm-cancel");
        }
        change_vm(&mut panel, json!({"state":"busy","fullDisk":[]}));
        assert!(text(&panel, "Disk full. Free up space before continuing."));
    }

    #[test]
    fn both_ends_of_a_move_are_protected_until_a_failed_copy_can_be_removed() {
        let mut panel = sample(Tab::Vms);
        update(&mut panel, |state, _| {
            let data = state.sample_data();
            let provider = data.vms[1].provider.clone();
            data.vms[0].r#move = Some(crate::model::VmMove { step: "copying".into(), provider });
            let source = data.vms[0].name.clone();
            data.vms[1].moving_from = Some(source);
            state.show_vm("vm2".into());
        });
        let data = panel.state.overview().unwrap();
        assert!(removal(data, "vm1").is_none() && removal(data, "vm2").is_none());
        assert!(element(&panel, "vm-delete").disabled);
        assert!(!panel.elements().iter().any(|p| matches!(p.key.as_deref(), Some("vm-wake" | "vm-sleep" | "vm-create"))));
        update(&mut panel, |state, tx| {
            let mut next = state.overview().unwrap().clone();
            next.vms[0].r#move.as_mut().unwrap().step = "failed".into();
            state.receive(state.server().id, crate::link::Event::Overview(Box::new(next)), tx);
        });
        assert!(text(&panel, "Incomplete copy of"));
        dispatch(&mut panel, &["vm-delete", "confirm-go"], Method::DELETE, "/vms/vm2", None);
    }

    #[test]
    fn failed_copies_with_same_named_sources_are_removable_unless_a_matching_move_is_active() {
        let mut data: crate::model::Overview = serde_json::from_value(json!({"vms":[
            {"id":"first","name":"build","move":{"provider":"boat","step":"failed"}},
            {"id":"second","name":"build","move":{"provider":"boat","step":"failed"}},
            {"id":"third","name":"build","move":{"provider":"aws","step":"copying"}},
            {"id":"a","provider":"boat","movingFrom":"build"},
            {"id":"b","provider":"boat","movingFrom":"build"},
            {"id":"c","provider":"aws","movingFrom":"build"}
        ]}))
        .unwrap();
        assert!(removal(&data, "a").is_some() && removal(&data, "b").is_some());
        assert!(removal(&data, "c").is_none());
        data.vms[1].r#move.as_mut().unwrap().step = "checking".into();
        assert!(removal(&data, "a").is_none() && removal(&data, "b").is_none());
    }

    #[test]
    fn deletion_rechecks_the_machine_and_the_warning_when_live_data_changes() {
        let mut panel = sample(Tab::Vms);
        activate_all(&mut panel, &["vm-vm1", "vm-details"]);
        let change_vm = |panel: &mut Runtime<State>, change: fn(&mut crate::model::Vm)| {
            panel.update(move |state, tx| {
                let mut next = state.overview().unwrap().clone();
                change(&mut next.vms[0]);
                state.receive(state.server().id, crate::link::Event::Overview(Box::new(next)), tx);
            });
            settle(panel);
        };
        activate(&mut panel, "vm-delete");
        change_vm(&mut panel, |vm| vm.last_activity_at = Some(232));
        assert!(panel.state.confirm.is_some());
        change_vm(&mut panel, |vm| vm.sandbox_id = Some("replacement".into()));
        assert!(panel.state.confirm.is_none());
        activate(&mut panel, "vm-delete");
        change_vm(&mut panel, |vm| vm.workflows.push("deployment".into()));
        assert!(panel.state.confirm.is_none());
        activate(&mut panel, "vm-delete");
        change_vm(&mut panel, |vm| vm.moving_from = Some("other".into()));
        assert!(panel.state.confirm.is_none());
        change_vm(&mut panel, |vm| {
            vm.moving_from = None;
            vm.moved_to = Some("other on Boat".into());
        });
        assert!(panel.state.confirm.is_none());
        activate(&mut panel, "vm-delete");
        panel.update(|state, _| {
            state.sample_data().vms[0].existing_machine = true;
            state.confirmed();
            assert!(state.recorded_calls.is_empty());
        });
    }

    #[test]
    fn settings_send_the_selected_provider_budget_idle_time_and_update_actions() {
        let mut panel = sample(Tab::Settings);
        update(&mut panel, |s, _| {
            let settings = &mut s.sample_data().settings;
            settings.provider_idle_minutes = None;
            settings.idle_minutes = 15;
        });
        dispatch(&mut panel, &["idle-less"], Method::PUT, "/settings", Some(json!({"idleMinutes": 10})));
        dispatch(&mut panel, &["idle-more"], Method::PUT, "/settings", Some(json!({"idleMinutes": 20})));
        dispatch(&mut panel, &["budget-remove", "confirm-go"], Method::PUT, "/budget", Some(json!({"monthlyUsd": null})));
        update(&mut panel, |s, _| s.fields.budget.text = "$41.75".into());
        dispatch(&mut panel, &["budget-save"], Method::PUT, "/budget", Some(json!({"monthlyUsd": 41.75})));
        dispatch(&mut panel, &["budget-stop"], Method::PUT, "/budget", Some(json!({"stopAtLimit": true})));
        dispatch(&mut panel, &["default-provider", "provider-boat"], Method::POST, "/providers/boat/default", Some(json!({})));
        dispatch(&mut panel, &["auto-update"], Method::PUT, "/settings", Some(json!({"autoUpdate": false})));
        dispatch(&mut panel, &["update"], Method::POST, "/update", Some(json!({})));
        update(&mut panel, |s, _| s.sample_data().bridge.update = None);
        dispatch(&mut panel, &["update-check"], Method::POST, "/update/check", Some(json!({})));
    }

    #[test]
    fn sleep_timers_respect_provider_defaults_and_replace_only_the_selected_value() {
        let mut panel = sample(Tab::Settings);
        update(&mut panel, |s, _| {
            let data = s.sample_data();
            data.settings = serde_json::from_value(json!({"providerIdleMinutes": {}})).unwrap();
            for (provider, minutes) in data.providers.iter_mut().zip([15, 30, 45]) {
                provider.default_idle_minutes = minutes;
            }
        });
        assert!(text(&panel, "15 min") && text(&panel, "30 min") && text(&panel, "45 min"));
        dispatch(&mut panel, &["idle-more-boat"], Method::PUT, "/settings", Some(json!({"providerIdleMinutes":{"boat":35}})));
        update(&mut panel, |s, _| {
            s.sample_data().settings =
                serde_json::from_value(json!({"providerIdleMinutes":{"instabox":1,"boat":19,"aws":240,"ssh":12}})).unwrap();
        });
        dispatch(
            &mut panel,
            &["idle-less-boat"],
            Method::PUT,
            "/settings",
            Some(json!({
                "providerIdleMinutes":{"instabox":1,"boat":15,"aws":240,"ssh":12}
            })),
        );
    }

    #[test]
    fn devices_agents_and_variables_send_only_the_intended_changes() {
        let mut panel = sample(Tab::Devices);
        update(&mut panel, |s, _| s.fields.device.text = " Example laptop ".into());
        dispatch(&mut panel, &["pair"], Method::POST, "/pairing", Some(json!({"name": "Example laptop", "manageLinks": true})));
        update(&mut panel, |s, _| s.fields.device.clear());
        dispatch(&mut panel, &["pair"], Method::POST, "/pairing", Some(json!({"name": "Device 4", "manageLinks": true})));
        dispatch(&mut panel, &["device-remove-c1", "confirm-go"], Method::DELETE, "/clients/c1", None);
        dispatch(&mut panel, &["tab-secrets", "use-a3"], Method::POST, "/agents/a3/use", Some(json!({})));
        activate(&mut panel, "env-add");
        update(&mut panel, |s, _| {
            s.fields.env_name.text = " EXAMPLE ".into();
            s.fields.env_value.text = "test".into();
        });
        dispatch(&mut panel, &["env-save"], Method::PUT, "/env", Some(json!({"vars":{"EXAMPLE":"test"}})));
        activate_all(&mut panel, &["env-cancel", "env-change-DATABASE_URL"]);
        update(&mut panel, |s, _| s.fields.env_value.text = "replacement".into());
        dispatch(&mut panel, &["env-save"], Method::PUT, "/env", Some(json!({"vars":{"DATABASE_URL":"replacement"}})));
        activate(&mut panel, "env-cancel");
        dispatch(&mut panel, &["env-remove-DATABASE_URL", "confirm-go"], Method::DELETE, "/env/DATABASE_URL", None);
    }
}

#[test]
fn low_disk_notices_can_be_dismissed_and_open_the_correct_vm_on_a_cold_or_warm_start() {
    let mut panel = sample(Tab::Vms);
    let scene = load_scene("low-disk");
    update(&mut panel, move |s, _| scene(s));
    assert!(text(&panel, "quiet-fern is low on disk space"));
    assert!(text(&panel, "High memory"));
    activate(&mut panel, "dismiss-disk-vm1");
    assert!(panel.state.server().notices.is_empty());
    for cold in [false, true] {
        update(&mut panel, move |s, tx| {
            let overview = cold.then(|| s.servers[0].overview.take().unwrap());
            s.show_notice(crate::state::LOCAL, "disk-vm1", tx);
            if let Some(data) = overview {
                s.receive(s.server().id, crate::link::Event::Overview(Box::new(data)), tx);
            }
        });
        assert_eq!(panel.state.vm.as_deref(), Some("vm1"));
        assert!(text(&panel, "Disk"));
        assert!(text(&panel, "GPU temperature"));
        activate(&mut panel, "vm-back");
    }
}

#[test]
fn warnings_open_the_matching_management_page_and_return_to_alerts() {
    let scene = load_scene("all-alerts");
    for (warning, tab, key) in [
        ("highlight-budget", Tab::Settings, "budget-section"),
        ("highlight-device-c1", Tab::Devices, "device-c1"),
        ("highlight-agent-a1", Tab::Secrets, "agent-a1"),
        ("highlight-provider-instabox", Tab::Secrets, "account-instabox"),
    ] {
        let mut state = State::new(None);
        scene(&mut state);
        let mut panel = Runtime::new(state, view, SIZE, Env::new(false, 2.0));
        settle(&mut panel);
        activate(&mut panel, warning);
        assert_eq!(panel.state.tab, tab, "{warning}");
        assert_eq!(focus(&panel).as_deref(), Some("admin-back"));
        let parts = panel.elements();
        let rect = |key: &str| by_key(&parts, key).rect;
        let [_, top, _, height] = rect(key);
        assert!(top >= rect("subhead")[3] && top + height <= rect("utilities")[1], "{key} at {top} with height {height}");
        activate(&mut panel, "admin-back");
        assert_eq!(panel.state.menu, Some(Menu::Alerts));
    }
}

#[test]
fn toolbar_actions_match_with_and_without_alerts() {
    for dark in [true, false] {
        for &(name, build) in crate::scenes::ALL {
            if !matches!(name, "daily" | "all-alerts" | "vms") {
                continue;
            }
            let mut state = State::new(None);
            build(&mut state);
            state.menu = None;
            let mut panel = Runtime::new(state, view, SIZE, Env::new(dark, 2.0));
            panel.set_max_native_materials(MATERIAL_LIMIT);
            for clear in [false, true] {
                if clear {
                    panel.update(|s, _| {
                        let server = &mut s.servers[0];
                        server.overview = Some(Default::default());
                        server.log = Default::default();
                        server.notices.clear();
                    });
                }
                settle(&mut panel);
                let parts = panel.elements();
                let mut prev = None;
                for key in ["alerts", "new-vm", "dashboard"] {
                    let button = by_key(&parts, key);
                    let [x, y, w, h] = button.rect;
                    assert_eq!([w, h], [32.0, 32.0], "{key}");
                    assert_eq!(y, 10.0);
                    assert!(button.label.is_some() && !button.material_fallback);
                    if let Some(end) = prev {
                        assert_eq!(x - end, 8.0);
                    }
                    prev = Some(x + w);
                }
                let alerts = panel.state.server().highlights(now_ms()).len();
                let bell = by_key(&parts, "alerts");
                assert_eq!(bell.label.as_deref(), Some(count(alerts, "alert").as_str()));
                assert_eq!(alerts > 0, parts.iter().any(|p| p.key.as_deref() == Some("alert-indicator")));
                assert_eq!(panel.system_materials().len(), 4);
                activate(&mut panel, "alerts");
                if alerts == 0 {
                    assert!(text(&panel, "Alerts") && text(&panel, "No alerts"));
                } else {
                    assert!(text(&panel, &count(alerts, "alert")));
                }
                press(&mut panel, Key::Escape);
            }
        }
    }
}

#[test]
fn expanded_content_and_actions_share_equal_insets() {
    let mut panel = sample(Tab::Vms);
    for (row, power) in [("vm-vm1", "vm-sleep"), ("vm-vm3", "vm-wake")] {
        activate(&mut panel, row);
        let parts = panel.elements();
        let rect = |k| by_key(&parts, k).rect;
        let [x, y, w, h] = rect(row);
        let [left, top, width, height] = rect(power);
        let [right, _, second, _] = rect("vm-details");
        assert_eq!(left - x, 12.0);
        assert_eq!(x + w - right - second, 12.0);
        assert!((width - second).abs() <= 1.0);
        assert_eq!(right - left - width, 8.0);
        let container = rect(&format!("unit-{}", panel.state.expanded.as_ref().unwrap()));
        assert_eq!(container[1] + container[3] - top - height, 12.0);
        let intro = parts.iter().find(|p| p.text.as_deref().is_some_and(|s| s.starts_with("Instabox · "))).unwrap();
        assert!(intro.rect[1] >= y + h + 9.0);
        assert_eq!(intro.rect[0], left);
        press(&mut panel, Key::Escape);
    }
}

#[test]
fn managed_sandboxes_disclose_the_full_dock_without_power_actions() {
    let mut panel = sample(Tab::Vms);
    let dock = panel.state.overview().unwrap().sandboxes()[0].dock.clone().unwrap();
    assert!(!text(&panel, &dock));
    activate(&mut panel, "capy-01JAAAAAAAAAAAAAAAAAFERN01");
    assert!(text(&panel, &dock) && text(&panel, "Managed by Capy"));
    assert!(panel.elements().iter().all(|p| !matches!(p.key.as_deref(), Some("vm-delete" | "vm-wake" | "vm-sleep"))));
    let data = panel.state.overview().unwrap().clone();
    panel.update_if(move |s, tx| s.receive(s.server().id, crate::link::Event::Overview(Box::new(data)), tx));
    settle(&mut panel);
    assert!(text(&panel, &dock));
    press(&mut panel, Key::Escape);
    assert!(panel.state.expanded.is_none());
}

fn long_list(tab: Tab) -> Runtime<State> {
    let mut panel = sample(tab);
    update(&mut panel, move |s, tx| {
        tx.instant();
        let overview = s.sample_data();
        overview.capy = None;
        let mut vm = overview.vms[0].clone();
        vm.sessions.truncate(1);
        vm.open_code_sessions.clear();
        vm.sessions[0].pull_request = None;
        overview.vms = (0..80)
            .map(|i| {
                vm.id = format!("box-{i}");
                vm.sessions[0].thread_id = format!("chat-{i}");
                vm.clone()
            })
            .collect();
        tx.focus(tab_key(tab), true);
    });
    panel
}

#[test]
fn keyboard_navigation_reaches_every_row_in_long_lists() {
    for (tab, prefix) in [(Tab::Vms, "vm-box"), (Tab::Sessions, "session-chat")] {
        let mut panel = long_list(tab);
        let mounted = |panel: &Runtime<State>| {
            panel.elements().iter().filter(|part| part.key.as_ref().is_some_and(|key| key.starts_with(prefix))).count()
        };
        assert!(mounted(&panel) < 50);
        for index in 0..80 {
            press(&mut panel, Key::Down);
            assert_eq!(focus(&panel), Some(format!("{prefix}-{index}")));
        }
        press(&mut panel, Key::Enter);
        if tab == Tab::Vms {
            assert_eq!(panel.state.expanded.as_deref(), Some("box-79"));
            let parts = panel.elements();
            let rect = |key| by_key(&parts, key).rect;
            let bottom = rect("vms-page");
            let details = rect("vm-details");
            assert!(details[1] + details[3] <= bottom[1] + bottom[3]);
            activate(&mut panel, "vm-details");
        }
        assert_eq!(panel.state.vm.as_deref(), Some("box-79"));
        press(&mut panel, Key::Escape);
        assert_eq!(focus(&panel), Some(format!("{prefix}-79")));
        panel.set_system_screen_reader(true);
        settle(&mut panel);
        assert_eq!(mounted(&panel), 80);
    }
}

#[test]
fn tab_traversal_includes_offscreen_rows_and_nested_links() {
    let mut panel = long_list(Tab::Vms);
    update(&mut panel, |_, tx| tx.focus("tab-secrets", true));
    let mut back = rune::KeyEvent { key: Key::Tab, mods: Default::default() };
    back.mods.shift = true;
    panel.key(back);
    settle(&mut panel);
    assert_eq!(focus(&panel).as_deref(), Some("vm-box-79"));

    let mut panel = details_with_offscreen_link(false, "vm-page");
    press(&mut panel, Key::Tab);
    assert_eq!(focus(&panel).as_deref(), Some("pull-thread-79"));
}

#[test]
fn returning_after_a_reorder_reveals_the_original_machine_or_session() {
    for (tab, prefix) in [(Tab::Vms, "vm-box"), (Tab::Sessions, "session-chat")] {
        let mut panel = long_list(tab);
        update(&mut panel, move |_, tx| tx.scroll_key_to(if tab == Tab::Vms { "unit-box-79" } else { "session-chat-79" }, 120.0));
        if tab == Tab::Vms {
            activate_all(&mut panel, &["vm-box-79", "vm-details"]);
        } else {
            activate(&mut panel, "session-chat-79");
        }
        assert_eq!(panel.state.vm.as_deref(), Some("box-79"));
        update(&mut panel, |s, tx| {
            s.sample_data().vms.reverse();
            s.close_vm(tx);
        });
        assert_eq!(focus(&panel), Some(format!("{prefix}-79")));
    }
}

#[test]
fn menu_focus_starts_on_the_first_action_and_returns_to_its_trigger() {
    let mut panel = sample(Tab::Vms);
    for (button, first) in [("servers", "server-0"), ("usage", "usage-budget"), ("alerts", "highlight-session-t2")] {
        activate(&mut panel, button);
        assert_eq!(focus(&panel).as_deref(), Some(first));
        press(&mut panel, Key::Escape);
        assert_eq!(focus(&panel).as_deref(), Some(button));
    }
}

#[test]
fn cached_pages_keep_the_deployment_and_warn_until_reconnected() {
    use crate::link::Event;
    for tab in [Tab::Settings, Tab::Devices, Tab::Secrets, Tab::Vms] {
        let mut panel = sample(tab);
        update(&mut panel, move |s, tx| {
            if tab == Tab::Vms {
                s.show_vm("vm1".into());
            }
            s.receive(s.server().id, Event::Offline("Disconnected".into()), tx);
        });
        assert!(text(&panel, "This Mac") && text(&panel, "Reconnecting"));
        let tree = panel.accessibility_tree();
        let servers = tree.nodes.iter().find(|(_, n)| n.author_id() == Some("servers")).unwrap();
        assert!(servers.1.label().unwrap().contains("Reconnecting"));
        activate_all(&mut panel, &["servers", "server-0"]);
        assert_eq!(panel.state.tab, tab);
        assert_eq!(panel.state.vm.is_some(), tab == Tab::Vms);
        panel.update_if(|s, tx| s.receive(s.server().id, Event::Online, tx));
        settle(&mut panel);
        assert!(!text(&panel, "Reconnecting"));
        panel.update_if(|s, tx| s.receive(s.server().id, Event::NotSetUp, tx));
        settle(&mut panel);
        assert!(panel.state.overview().is_none() && panel.state.vm.is_none());
        assert!(text(&panel, "Not set up"));
    }
}

#[test]
fn notification_targets_work_before_and_after_the_overview_arrives() {
    use crate::link::Event;
    for (tag, key) in [
        ("init:p1", "vm-back"),
        ("move-vm1", "vm-back"),
        ("vm1:memory", "vm-back"),
        ("budget", "budget-section"),
        ("instabox", "account-instabox"),
    ] {
        for cold in [false, true] {
            let mut panel = sample(Tab::Vms);
            update(&mut panel, move |s, tx| {
                let data = cold.then(|| s.servers[0].overview.take().unwrap());
                s.show_notice(crate::state::LOCAL, tag, tx);
                if let Some(data) = data {
                    s.receive(s.server().id, Event::Overview(Box::new(data)), tx);
                }
            });
            keys(&panel, &[key]);
        }
    }
}

#[test]
fn alerts_never_carry_a_draft_to_another_deployment() {
    let mut panel = sample(Tab::Settings);
    panel.update(|s, tx| {
        s.fields.budget.text = "900".into();
        s.fields.device.text = "tablet".into();
        s.show_notice(crate::state::LOCAL, "budget", tx);
        assert_eq!(s.fields.budget.text, "900");
        assert_eq!(s.fields.device.text, "tablet");
        let origin = "https://another.example.com";
        let mut other = crate::state::Server::new(origin.into());
        other.overview = s.server().overview.clone();
        s.servers.push(other);
        s.show_notice(origin, "budget", tx);
    });
    assert_eq!(panel.state.current, 1);
    assert_eq!(panel.state.tab, Tab::Settings);
    assert!(panel.state.fields.budget.text.is_empty() && panel.state.fields.device.text.is_empty());
}

#[test]
fn historical_sessions_do_not_keep_the_clock_ticking_each_second() {
    let mut panel = sample(Tab::Sessions);
    let now = now_ms();
    let data = panel.state.sample_data();
    data.vms.truncate(1);
    let vm = &mut data.vms[0];
    vm.open_code_sessions.clear();
    let mut old = vm.sessions[0].clone();
    old.activity.state = SessionState::Done;
    vm.sessions = (0..1_000)
        .map(|i| {
            old.activity.since = Some(now - 86_400_000 - i * 60);
            old.clone()
        })
        .collect();
    assert_eq!(refresh_after(&panel.state, now), Some(30_000));
    let session = &mut panel.state.sample_data().vms[0].sessions[0];
    session.activity.since = Some(now - 8_000);
    assert_eq!(refresh_after(&panel.state, now), Some(2_000));
    panel.state.sample_data().vms[0].sessions[0].activity.state = SessionState::Working;
    assert_eq!(refresh_after(&panel.state, now), Some(1_000));
    panel.state.show_tab(Tab::Vms);
    assert_eq!(refresh_after(&panel.state, now), Some(30_000));
    panel.state.show_tab(Tab::Settings);
    assert_eq!(refresh_after(&panel.state, now), None);
}

#[test]
fn session_buttons_announce_status_and_time() {
    let mut panel = sample(Tab::Sessions);
    update(&mut panel, |s, _| {
        s.sample_data().vms[0].sessions[0].activity.since = Some(now_ms() - 198_000);
    });
    let parts = panel.elements();
    let label = |key| by_key(&parts, key).label.as_deref().unwrap();
    assert!(label("session-t1").contains("Working 3m"));
    assert!(label("session-t2").contains("Needs approval"));
}

#[test]
fn sleep_countdowns_change_on_time_even_without_fresh_stats() {
    let mut panel = sample(Tab::Vms);
    let now = now_ms();
    let data = panel.state.sample_data();
    data.vms.truncate(1);
    let vm = &mut data.vms[0];
    vm.sessions.clear();
    vm.sleeps_at = Some(now + 62_000);
    assert_eq!(refresh_after(&panel.state, now), Some(2_000));
    panel.state.show_vm("vm1".into());
    assert_eq!(refresh_after(&panel.state, now + 60_000), Some(2_000));
    assert_eq!(refresh_after(&panel.state, now + 62_000), Some(30_000));
}

#[test]
fn secondary_headers_offer_the_dashboard_and_switch_without_carrying_drafts() {
    for tab in [Tab::Settings, Tab::Devices, Tab::Secrets, Tab::Vms] {
        let mut panel = sample(tab);
        update(&mut panel, move |s, _| {
            s.servers.push(crate::state::Server::new("https://test.example".into()));
            if tab == Tab::Vms {
                s.show_vm("vm1".into());
            }
            s.fields.budget.text = "21".into();
        });
        activate(&mut panel, "servers");
        keys(&panel, &["server-1", "server-add", "dashboard"]);
        let menu = element(&panel, "menu").rect;
        assert!(menu[0] >= 0. && menu[0] + menu[2] <= SIZE.0);
        press(&mut panel, Key::Escape);
        assert_eq!(focus(&panel).as_deref(), Some("servers"));
        activate_all(&mut panel, &["servers", "server-1"]);
        assert!(panel.state.fields.budget.text.is_empty());
        assert!(panel.state.vm.is_none() && panel.state.menu.is_none());
    }
}

#[test]
fn session_order_prioritizes_requests_then_recency_and_preserves_ties_across_apps() {
    let mut panel = sample(Tab::Sessions);
    update(&mut panel, |state, tx| {
        use crate::model::{Activity, OpenCodeSession, T3Session};
        let vms = &mut state.sample_data().vms;
        vms.truncate(1);
        let vm = &mut vms[0];
        let working = Activity { state: SessionState::Working, since: Some(50) };
        vm.sessions = vec![
            T3Session { thread_id: "earlier".into(), activity: Activity { since: Some(10), ..working }, ..Default::default() },
            T3Session { thread_id: "tied".into(), activity: working, ..Default::default() },
        ];
        vm.open_code_sessions = vec![
            OpenCodeSession { id: "also-tied".into(), activity: working, ..Default::default() },
            OpenCodeSession {
                id: "review".into(),
                activity: Activity { state: SessionState::Approval, since: None },
                ..Default::default()
            },
        ];
        tx.focus("tab-sessions", true);
    });
    for id in ["review", "tied", "also-tied", "earlier"] {
        press(&mut panel, Key::Tab);
        assert_eq!(focus(&panel), Some(format!("session-{id}")));
    }
}

fn grouped_sessions(room: f32, active: usize) -> Runtime<State> {
    let mut panel = long_list(Tab::Sessions);
    update(&mut panel, |s, _| {
        s.room = room;
        for vm in &mut s.sample_data().vms[active..] {
            vm.sessions[0].activity.state = SessionState::Done;
        }
    });
    panel
}

#[test]
fn distant_session_groups_share_one_window_and_keep_their_heading_between_rows() {
    let mut panel = grouped_sessions(SIZE.1, 40);
    keys(&panel, &["session-chat-0"]);
    assert!(!text(&panel, "Recent"));
    assert!(!panel.elements().iter().any(|part| part.key.as_deref() == Some("session-chat-40")));

    update(&mut panel, |_, tx| tx.scroll_key_to("session-chat-40", 200.0));
    let parts = panel.elements();
    let rect = |key| by_key(&parts, key).rect;
    let last_active = rect("session-chat-39");
    let heading = rect("group-Recent");
    let first_recent = rect("session-chat-40");
    assert!(text(&panel, "Recent"));
    assert_eq!(heading[1] - (last_active[1] + last_active[3]), 3.0);
    assert_eq!(first_recent[1] - (heading[1] + heading[3]), 3.0);
    assert!(!parts.iter().any(|part| part.key.as_deref() == Some("session-chat-0")));
}

#[test]
fn arrows_cross_the_session_heading_instead_of_leaving_the_list() {
    for room in [320.0, 400.0, SIZE.1] {
        let mut panel = grouped_sessions(room, 40);
        let down = (0..80).map(|i| (i, Key::Down));
        let up = (0..79).rev().map(|i| (i, Key::Up));
        for (index, direction) in down.chain(up) {
            press(&mut panel, direction);
            assert_eq!(focus(&panel), Some(format!("session-chat-{index}")), "height {room}");
        }
    }
}

#[test]
fn tab_order_spans_session_groups_in_both_directions_without_mounting_the_entire_page() {
    for room in [SIZE.1, 400.0] {
        check_session_tab_order(room);
    }
}

fn check_session_tab_order(room: f32) {
    let mut panel = grouped_sessions(room, 40);
    update(&mut panel, |s, tx| {
        for i in [0, 39, 79] {
            s.sample_data().vms[i].sessions[0].pull_request = Some(Default::default());
        }
        tx.focus("tab-secrets", true);
    });
    let mut order = Vec::new();
    for i in 0..80 {
        order.push(format!("session-chat-{i}"));
        if matches!(i, 0 | 39 | 79) {
            order.push(format!("pull-chat-{i}"));
        }
    }
    for backwards in [true, false] {
        if !backwards {
            update(&mut panel, |_, tx| tx.focus("tab-sessions", true));
        }
        for i in 0..order.len() {
            let mut key = rune::KeyEvent { key: Key::Tab, mods: Default::default() };
            key.mods.shift = backwards;
            panel.key(key);
            settle(&mut panel);
            let expected = &order[if backwards { order.len() - 1 - i } else { i }];
            assert_eq!(focus(&panel).as_ref(), Some(expected), "backwards={backwards} index={i}");
        }
        assert!(panel.elements().iter().filter(|p| p.key.as_ref().is_some_and(|key| key.starts_with("session-chat"))).count() < 60);
    }
}

#[test]
fn assistive_actions_reach_offscreen_rows_and_links() {
    for tab in [Tab::Vms, Tab::Sessions] {
        let mut panel = long_list(tab);
        panel.set_system_screen_reader(true);
        update(&mut panel, |s, _| {
            let vm = &mut s.sample_data().vms[79];
            vm.sessions[0].pull_request = Some(crate::model::PullRequest { number: 7942, ..Default::default() });
            vm.full_disk = Some(serde::de::IgnoredAny);
        });
        let tree = panel.accessibility_tree();
        let node = |key: &str| &tree.nodes.iter().find(|(_, n)| n.author_id() == Some(key)).unwrap().1;
        let prefix = if tab == Tab::Vms { "vm-box" } else { "session-chat" };
        for index in 0..80 {
            let row = node(&format!("{prefix}-{index}"));
            assert_eq!(row.role(), rune::a11y::Role::Button);
            assert!(row.supports_action(rune::a11y::Action::Click));
        }
        let target = if tab == Tab::Vms { "vm-box-79" } else { "session-chat-79" };
        if tab == Tab::Sessions {
            let link = node("pull-chat-79");
            assert_eq!(link.role(), rune::a11y::Role::Link);
            assert_eq!(link.label(), Some("Open pull request #7942"));
            assert!(link.supports_action(rune::a11y::Action::Click));
        } else {
            assert!(node(target).label().unwrap().contains("Disk full"));
        }
        assert!(panel.accessibility_action(target, rune::a11y::Action::Click, None));
        settle(&mut panel);
        if tab == Tab::Vms {
            assert_eq!(panel.state.expanded.as_deref(), Some("box-79"));
        } else {
            assert_eq!(panel.state.vm.as_deref(), Some("box-79"));
        }
    }
}

#[test]
fn expanded_sessions_preserve_distinct_agents_beyond_the_first_three() {
    let mut panel = sample(Tab::Vms);
    update(&mut panel, |s, _| {
        let overview = s.sample_data();
        overview.vms.truncate(1);
        let vm = &mut overview.vms[0];
        for i in 2..5 {
            let mut session = vm.sessions[0].clone();
            session.thread_id = format!("extra-{i}");
            session.put_away = i == 4;
            if session.put_away {
                session.agent.as_mut().unwrap().name = "Archived agent".into();
            }
            vm.sessions.push(session);
        }
        vm.open_code_sessions.push(crate::model::OpenCodeSession { id: "other".into(), ..Default::default() });
    });
    activate(&mut panel, "vm-vm1");
    let parts = panel.elements();
    for name in ["Codex", "Claude", "OpenCode"] {
        assert!(parts.iter().any(|p| p.label.as_deref() == Some(name)), "{name}");
    }
    assert!(!parts.iter().any(|p| p.label.as_deref() == Some("Archived agent")));
}

#[test]
fn device_and_resource_timers_only_tick_fast_for_visible_second_counts() {
    let mut panel = sample(Tab::Devices);
    panel.update(|s, _| s.sample_data().clients[0].created_at = 99_000);
    assert_eq!(refresh_after(&panel.state, 100_000), Some(1000));
    assert_eq!(refresh_after(&panel.state, 160_000), Some(30_000));
    panel.update(|s, _| s.sample_data().clients.clear());
    assert_eq!(refresh_after(&panel.state, 160_000), None);
    panel.update(|s, _| {
        s.show_vm("vm1".into());
        let vm = &mut s.sample_data().vms[0];
        vm.stats.as_mut().unwrap().at = 99_000;
        vm.sessions.clear();
        vm.state = VmState::Sleeping;
    });
    assert_eq!(refresh_after(&panel.state, 100_000), Some(30_000));
}

#[test]
fn toolbar_tracks_live_changes_without_leaving_the_page() {
    let mut panel = sample(Tab::Sessions);
    let before = panel.state.server().alert_count(now_ms());
    update(&mut panel, |s, _| {
        let server = &mut s.servers[0];
        server.status = Status::Online;
        let data = server.overview.as_mut().unwrap();
        data.budget.spent.amount = 45.0;
        data.budget.level = BudgetLevel::Warning;
    });
    assert!(text(&panel, "Budget 90%"));
    assert!(element(&panel, "usage").label.unwrap().contains("$45.00"));
    assert_eq!(element(&panel, "alerts").label, Some(count(before + 1, "alert")));
    update(&mut panel, |s, _| s.sample_data().budget.monthly_usd = Some(60.0));
    assert!(text(&panel, "Budget 75%"));
    update(&mut panel, |s, _| {
        for provider in &mut s.sample_data().providers {
            provider.setup.state = "building".into();
        }
    });
    assert!(element(&panel, "new-vm").disabled);
    update(&mut panel, |s, _| s.sample_data().providers[0].setup.state = "ready".into());
    activate(&mut panel, "new-vm");
    assert_eq!(panel.state.menu, Some(Menu::NewVm));
    press(&mut panel, Key::Escape);
    update(&mut panel, |s, _| s.sample_data().providers.truncate(1));
    activate(&mut panel, "new-vm");
    assert_eq!(panel.state.recorded_calls.len(), 1);
    assert_eq!(panel.state.recorded_calls[0].path, "/vms");
}

#[test]
fn scrolling_to_an_updated_session_shows_the_latest_row_and_opens_its_vm() {
    let mut panel = long_list(Tab::Sessions);
    let id = "10000000-2121-4811-9a88-000000000079";
    let key = format!("session-{id}");
    update(&mut panel, move |s, _| {
        let session = &mut s.sample_data().vms[79].sessions[0];
        session.thread_id = id.into();
    });
    update(&mut panel, |s, _| {
        s.sample_data().vms[79].sessions[0].title = "Updated offscreen".into();
    });
    assert!(!text(&panel, "Updated offscreen"));
    update(&mut panel, |_, tx| tx.scroll_key_to(key.clone(), 120.0));
    assert!(text(&panel, "Updated offscreen"));
    update(&mut panel, move |_, tx| tx.focus(key, true));
    press(&mut panel, Key::Enter);
    assert_eq!(panel.state.vm.as_deref(), Some("box-79"));
}

#[test]
fn fast_scroll_keeps_rows_visible_in_both_directions() {
    for tab in [Tab::Vms, Tab::Sessions] {
        check_scroll_coverage(&mut long_list(tab), [180.0, 360.0, 720.0, 360.0, -180.0, -720.0, -360.0]);
    }
}

#[test]
fn repeated_scroll_steps_keep_the_boundary_between_session_groups_visible() {
    for room in [SIZE.1, 400.0] {
        let mut panel = grouped_sessions(room, 20);
        check_scroll_coverage(&mut panel, [180.0; 12].into_iter().chain([-180.0; 10]));
    }
}

fn check_scroll_coverage(panel: &mut Runtime<State>, steps: impl IntoIterator<Item = f32>) {
    let tab = panel.state.tab;
    let (page, prefix) = if tab == Tab::Vms { ("vms-page", "unit-box-") } else { ("sessions-page", "session-chat-") };
    let [x, top, width, height] = element(panel, page).rect;
    let bottom = top + height;
    let mut previous = 0.0;
    for delta in steps {
        panel.wheel(x + width / 2.0, top + height / 2.0, -delta);
        panel.frame(1.0 / 60.0);
        let offset = if tab == Tab::Vms { panel.state.list_at.unwrap_or_default() } else { panel.state.sessions_at };
        assert!((offset - previous) * delta > 0.0, "{page}: {previous} to {offset} after {delta}");
        previous = offset;
        let mut covered = top;
        for row in panel.elements().iter().filter(|p| p.key.as_deref().is_some_and(|k| k.starts_with(prefix) || k == "group-Recent")) {
            if covered + 3.0 >= bottom {
                break;
            }
            assert!(row.rect[1] <= covered + 3.0, "{page} at {offset}: gap from {covered} to {}", row.rect[1]);
            covered = covered.max(row.rect[1] + row.rect[3]);
        }
        assert!(covered + 3.0 >= bottom, "{page} at {offset} stopped at {covered}");
    }
}

fn center_of(panel: &Runtime<State>, key: &str) -> (f32, f32) {
    let [x, y, width, height] = element(panel, key).rect;
    (x + width / 2.0, y + height / 2.0)
}

#[test]
fn cancelling_a_tab_click_does_not_take_focus_from_a_later_press_in_the_same_frame() {
    let mut panel = long_list(Tab::Vms);
    let (x, y) = center_of(&panel, "tab-sessions");
    let (row_x, row_y) = center_of(&panel, "vm-box-1");
    panel.pointer_move(x, y);
    panel.pointer_down(x, y);
    panel.pointer_move(row_x, row_y);
    panel.pointer_up(row_x, row_y);
    panel.pointer_down(row_x, row_y);
    panel.frame(1.0 / 60.0);
    assert_eq!(panel.state.tab, Tab::Vms);
    assert_eq!(focus(&panel).as_deref(), Some("vm-box-1"));
}

#[test]
fn clicking_a_tab_then_pressing_tab_enters_the_new_list() {
    let mut panel = long_list(Tab::Vms);
    for (target, first) in [("tab-sessions", "session-chat-0"), ("tab-vms", "vm-box-0")] {
        let (x, y) = center_of(&panel, target);
        panel.pointer_move(x, y);
        panel.pointer_down(x, y);
        panel.frame(1.0 / 60.0);
        assert_eq!(focus(&panel).as_deref(), Some(target));
        assert_ne!(tab_key(panel.state.tab), target);
        panel.pointer_up(x, y);
        panel.frame(1.0 / 60.0);
        assert_eq!(tab_key(panel.state.tab), target);
        panel.key(rune::KeyEvent { key: Key::Tab, mods: Default::default() });
        panel.frame(1.0 / 60.0);
        assert_eq!(focus(&panel).as_deref(), Some(first));
    }
}

#[test]
fn immediate_enter_after_tab_opens_the_newly_focused_session() {
    for (start, backwards) in [("session-chat-0", false), ("session-chat-2", true)] {
        let mut panel = long_list(Tab::Sessions);
        update(&mut panel, move |_, tx| tx.focus(start, true));
        assert_eq!(focus(&panel).as_deref(), Some(start));
        let mut tab = rune::KeyEvent { key: Key::Tab, mods: Default::default() };
        tab.mods.shift = backwards;
        panel.key(tab);
        press(&mut panel, Key::Enter);
        assert_eq!(panel.state.vm.as_deref(), Some("box-1"));
    }
}

#[test]
fn first_tab_wraps_normally_outside_a_virtual_list() {
    for (start, backwards, end) in [("usage", true, "tab-secrets"), ("tab-secrets", false, "usage")] {
        let mut panel = long_list(Tab::Vms);
        update(&mut panel, move |_, tx| tx.focus(start, true));
        let mut tab = rune::KeyEvent { key: Key::Tab, mods: Default::default() };
        tab.mods.shift = backwards;
        panel.key(tab);
        settle(&mut panel);
        assert_eq!(focus(&panel).as_deref(), Some(end));
    }
}

fn details_with_offscreen_link(moving: bool, start: &'static str) -> Runtime<State> {
    let mut panel = sample(Tab::Vms);
    update(&mut panel, move |s, tx| {
        let vm = &mut s.sample_data().vms[0];
        if moving {
            vm.moving_from = Some("source".into());
        }
        vm.open_code_sessions.clear();
        let mut session = vm.sessions[0].clone();
        vm.sessions = (0..80)
            .map(|i| {
                session.thread_id = format!("thread-{i}");
                session.pull_request = (i == 79).then(Default::default);
                session.clone()
            })
            .collect();
        s.show_vm("vm1".into());
        tx.focus_when_shown(start, true);
    });
    panel
}

#[test]
fn details_wrap_through_offscreen_pull_requests_when_vm_actions_are_disabled() {
    for backwards in [true, false] {
        let mut panel = details_with_offscreen_link(true, "vm-back");
        if !backwards {
            update(&mut panel, |_, tx| tx.scroll_key_to("session-thread-79", 120.0));
            update(&mut panel, |_, tx| tx.focus("pull-thread-79", true));
            assert_eq!(focus(&panel).as_deref(), Some("pull-thread-79"));
        }
        let mut tab = rune::KeyEvent { key: Key::Tab, mods: Default::default() };
        tab.mods.shift = backwards;
        panel.key(tab);
        settle(&mut panel);
        assert_eq!(focus(&panel).as_deref(), Some(if backwards { "pull-thread-79" } else { "vm-back" }));
    }
}

fn queue_click(panel: &mut Runtime<State>, key: &str) {
    let (x, y) = center_of(panel, key);
    panel.pointer_move(x, y);
    panel.pointer_down(x, y);
    panel.pointer_up(x, y);
}

#[test]
fn a_pending_click_never_targets_the_deployment_opened_by_a_notification() {
    for (tab, path, key) in [
        (Tab::Sessions, &["new-vm"][..], "provider-boat"),
        (Tab::Vms, &["vm-vm1"], "vm-sleep"),
        (Tab::Settings, &[], "budget-stop"),
        (Tab::Secrets, &[], "env-change-DATABASE_URL"),
        (Tab::Vms, &["vm-vm1", "vm-details"], "vm-delete"),
        (Tab::Sessions, &[], "session-t1"),
    ] {
        let mut panel = sample(tab);
        for button in path {
            activate(&mut panel, button);
        }
        queue_click(&mut panel, key);
        update(&mut panel, move |s, tx| {
            let mut other = crate::state::Server::new("https://other.example".into());
            other.overview = s.overview().cloned();
            s.servers.push(other);
            s.show_notice("https://other.example", if key == "session-t1" { "vm2" } else { "vm1" }, tx);
        });
        assert_eq!(panel.state.current, 1);
        assert_eq!(panel.state.vm.as_deref(), Some(if key == "session-t1" { "vm2" } else { "vm1" }), "{key}");
        assert!(panel.state.recorded_calls.is_empty(), "{key}");
        assert!(panel.state.confirm.is_none() && panel.state.env_form.is_none(), "{key}");
    }
}

#[test]
fn a_disappearing_alert_does_not_open_a_missing_vm() {
    let mut panel = sample(Tab::Vms);
    activate(&mut panel, "alerts");
    queue_click(&mut panel, "highlight-session-t2");
    update(&mut panel, |s, tx| {
        let mut data = s.overview().unwrap().clone();
        data.vms.retain(|vm| vm.id != "vm1");
        s.receive(s.server().id, crate::link::Event::Overview(Box::new(data)), tx);
    });
    assert!(panel.state.vm.is_none());
    keys(&panel, &["tab-vms", "tab-settings"]);
}

#[test]
fn switching_between_populated_deployments_starts_at_the_first_vm() {
    let mut panel = long_list(Tab::Vms);
    update(&mut panel, |s, tx| {
        let mut other = crate::state::Server::new("https://other.example".into());
        other.overview = s.overview().cloned();
        s.servers.push(other);
        tx.scroll_key_to("unit-box-79", 100.0);
    });
    assert!(panel.state.list_at.unwrap() > 1000.0);
    activate_all(&mut panel, &["servers", "server-1"]);
    assert_eq!(panel.state.current, 1);
    assert!(panel.state.list_at.unwrap_or_default() < 1.0);
    assert!((70.0..150.0).contains(&center_of(&panel, "vm-box-0").1));
}

#[test]
fn back_finds_a_session_that_moved_from_a_short_group_to_a_long_one() {
    let mut panel = long_list(Tab::Sessions);
    update(&mut panel, |s, _| {
        let vms = &mut s.sample_data().vms;
        vms[0].sessions[0].activity.state = SessionState::Idle;
    });
    update(&mut panel, |_, tx| tx.scroll_key_to("session-chat-0", 120.0));
    activate(&mut panel, "session-chat-0");
    update(&mut panel, |s, tx| {
        let vms = &mut s.sample_data().vms;
        vms[0].sessions[0].activity = vms[1].sessions[0].activity;
        s.close_vm(tx);
    });
    assert_eq!(focus(&panel).as_deref(), Some("session-chat-0"));
    assert!((70.0..575.0).contains(&center_of(&panel, "session-chat-0").1));
}

#[test]
fn queued_creation_never_skips_the_picker_or_changes_provider() {
    for providers in [1, 2] {
        let mut panel = sample(Tab::Sessions);
        update(&mut panel, move |s, _| s.sample_data().providers.truncate(providers));
        queue_click(&mut panel, "new-vm");
        update(&mut panel, |s, _| {
            let list = &mut s.sample_data().providers;
            list.truncate(1);
            list[0].id = "other".into();
        });
        assert!(panel.state.recorded_calls.is_empty());
    }
}

#[test]
fn queued_timer_edits_use_the_value_shown_when_clicked() {
    let mut panel = sample(Tab::Settings);
    queue_click(&mut panel, "idle-more-instabox");
    update(&mut panel, |s, _| {
        let settings = &mut s.sample_data().settings;
        settings.provider_idle_minutes.as_mut().unwrap().insert("instabox".into(), 60);
    });
    assert!(panel.state.recorded_calls.is_empty());
    assert!(text(&panel, "60 min"));
}

#[test]
fn queued_power_actions_recheck_the_vm_before_sending() {
    for (row, key) in [("vm-vm1", "vm-sleep"), ("vm-vm3", "vm-wake")] {
        let mut panel = sample(Tab::Vms);
        activate(&mut panel, row);
        queue_click(&mut panel, key);
        update(&mut panel, |s, _| {
            let vms = &mut s.sample_data().vms;
            vms[0].r#move = Some(crate::model::VmMove { step: "copying".into(), ..Default::default() });
            vms[2].state = VmState::Starting;
        });
        assert!(panel.state.recorded_calls.is_empty(), "{key}");
    }
}

#[test]
fn queued_session_clicks_do_not_open_the_previous_vm_after_a_move() {
    let mut panel = sample(Tab::Sessions);
    queue_click(&mut panel, "session-t1");
    update(&mut panel, |s, _| {
        let vms = &mut s.sample_data().vms;
        let session = vms[0].sessions.remove(0);
        vms[1].sessions.push(session);
    });
    assert!(panel.state.vm.is_none());
}
