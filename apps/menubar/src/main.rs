//! VM Bridge in the Mac's menu bar: an icon, and a panel under it that shows one VM Bridge at a time.

mod alerts;
mod client;
mod format;
mod link;
mod model;
mod saved;
#[cfg(any(debug_assertions, test))]
mod scenes;
mod state;
mod t3;
mod traffic;
mod ui;
mod updater;

use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use rune::{App, AppHandle, AppSpec, Display, Key, KeyEvent, Tray, TrayEvent, TrayIcon, TrayItem, TraySpec, Tx, WindowOptions};

use format::now_ms;
use state::{State, read_permission};

/// The dashboard's fonts, unpacked from WOFF2, which Rune does not read.
const FONTS: &[&[u8]] = &[include_bytes!("../assets/fonts/MonaSans.ttf"), include_bytes!("../assets/fonts/FragmentMono.ttf")];
/// The families as the files name themselves. Under any other name macOS draws its own font instead, without a word.
const FAMILIES: (&str, &str) = ("Mona Sans ExtraLight", "Fragment Mono");

/// Space between the menu bar and the panel, and between the panel and the screen's edge.
const GAP: f32 = 6.0;

/// When the panel last closed. A click on the icon first takes the panel's focus, which closes it, and must not open it again.
static CLOSED_AT: AtomicI64 = AtomicI64::new(0);

type SharedTray = Arc<Mutex<Option<Tray>>>;

fn panel_options() -> WindowOptions {
    WindowOptions::launcher_panel().macos(|mac| mac.corner_radius(ui::RADIUS).shadow(true))
}

fn main() {
    rune::set_app_id(saved::APP_ID);
    let spec = AppSpec::<State> {
        fonts: FONTS,
        families: FAMILIES,
        setup: Some(|state, waker| state.load_logos(waker)),
        poll: Some(|state, _, tx| {
            let gone = state.expire(tx.unix_ms());
            if gone {
                // Time caused it, not the user, and Rune would drop the message at once.
                tx.animated();
            }
            gone
        }),
        on_key: Some(on_key),
        #[cfg(debug_assertions)]
        scenes: scenes::ALL,
        ..AppSpec::without_init("VM Bridge", ui::SIZE, ui::view)
    };
    let app = App::new(spec);
    let handle = app.handle();
    let tray: SharedTray = Arc::default();

    // Set before the app runs, so a click that starts the app is not missed.
    let (clicked, clicked_tray) = (handle.clone(), tray.clone());
    rune_notify::on_click(move |click| {
        let (server, vm) = (click.get("server").unwrap_or_default().to_owned(), click.get("vm").unwrap_or_default().to_owned());
        // Clicks may arrive on any thread, and the panel is placed from the main one.
        let (app, tray) = (clicked.clone(), clicked_tray.clone());
        clicked.update(move |state, tx| {
            state.show_notice(&server, &vm, tx);
            open(&app, &tray);
        });
    });

    let (state_handle, ready_handle, ready_tray) = (handle.clone(), handle, tray.clone());
    app.init(move || State::new(Some(state_handle)))
        .windowless()
        .keep_running()
        .accessory()
        .max_native_materials(ui::MATERIAL_LIMIT)
        .fit_content_height()
        .window_options(panel_options())
        .on_focus(|_, focused, tx| {
            if !focused {
                tx.close_window();
            }
        })
        .on_power(|state, event, tx| {
            tx.live_only();
            if let rune::PowerEvent::DidWake { .. } = event {
                for link in state.servers.iter().filter_map(|server| server.link.as_ref()) {
                    link.resumed();
                }
            }
        })
        .on_close(|state, _| {
            CLOSED_AT.store(now_ms(), Ordering::Relaxed);
            state.open = false;
            state.detail_tab_order = false;
            state.menu = None;
            state.confirm = None;
        })
        .on_ready(move |_| start(&ready_handle, &ready_tray))
        .run();
    drop(lock(&tray).take());
}

/// Runs on the main thread once the hidden panel is ready, and again if the panel is ever made anew.
fn start(app: &AppHandle<State>, tray: &SharedTray) {
    if lock(tray).is_some() {
        return;
    }
    let spec = TraySpec::new(saved::APP_ID, "VM Bridge", tray_icon()).tooltip("VM Bridge").menu(vec![
        TrayItem::Action { id: "dashboard".into(), label: "Open Dashboard".into(), enabled: true },
        TrayItem::Separator,
        TrayItem::Action { id: "quit".into(), label: "Quit VM Bridge".into(), enabled: true },
    ]);
    let (events_app, events_tray) = (app.clone(), tray.clone());
    let made = Tray::new(spec, move |event| match event {
        TrayEvent::Activate { .. } => {
            if events_app.is_visible() {
                events_app.close();
            } else if now_ms() - CLOSED_AT.load(Ordering::Relaxed) > 250 {
                open(&events_app, &events_tray);
            }
        }
        TrayEvent::Menu(id) if id == "dashboard" => events_app.update(ui::open_dashboard),
        TrayEvent::Menu(id) if id == "quit" => events_app.quit(),
        _ => {}
    });
    match made {
        Ok(made) => *lock(tray) = Some(made),
        Err(error) => eprintln!("vmbridge: no menu bar icon: {error}"),
    }
    let (first_app, first_tray) = (app.clone(), tray.clone());
    app.update(move |state, _| {
        state.connect();
        if state.saved.first_launch() {
            // Shows where the app lives. macOS puts a new icon in its place a moment after it is made.
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(500));
                let app = first_app.clone();
                first_app.update(move |_, _| open(&app, &first_tray));
            });
        }
    });
    read_permission(app);
    let login = app.clone();
    std::thread::spawn(move || {
        let on = rune::login_item::status().is_enabled();
        login.update(move |state, _| state.opens_at_login = on);
    });
}

fn open(app: &AppHandle<State>, tray: &SharedTray) {
    let icon = lock(tray).as_ref().and_then(Tray::rect);
    let place = under(icon);
    if let Some((left, top, _)) = place {
        app.set_logical_position((left.into(), top.into()));
    }
    app.update(move |state, tx| {
        if let Some((.., room)) = place {
            state.room = room;
        }
        state.opened(tx);
    });
    app.open();
    read_permission(app);
}

/// The panel's left and top under the icon, whose rectangle is in desktop pixels, kept on the icon's screen, and the height
/// there is below that. Where macOS does not say where the icon is, that is the right end of the main screen's menu bar.
fn under(icon: Option<[i32; 4]>) -> Option<(f32, f32, f32)> {
    let displays = rune::displays();
    let below_icon = |[x, y, width, height]: [i32; 4]| {
        let (middle, row) = (x + width / 2, y + height / 2);
        let shows = |display: &&Display| {
            let ((left, top), (wide, high)) = (display.position, display.size);
            (left..left + wide as i32).contains(&middle) && (top..top + high as i32).contains(&row)
        };
        displays.iter().find(shows).map(|screen| (screen, middle, y + height))
    };
    let below_menu_bar = || {
        let screen = displays.iter().find(|display| display.primary)?;
        let ((left, top), (width, _)) = screen.work_area();
        Some((screen, left + width as i32, top))
    };
    let (screen, middle, top) = icon.and_then(below_icon).or_else(below_menu_bar)?;
    let points = |pixels: i32| pixels as f32 / screen.scale as f32;
    let panel_width = ui::SIZE.0;
    let (left, right) = (points(screen.position.0) + GAP, points(screen.position.0 + screen.size.0 as i32) - GAP - panel_width);
    let ((_, work_top), (_, work_height)) = screen.work_area();
    let top = points(top) + GAP;
    let room = points(work_top + work_height as i32) - GAP - top;
    Some(((points(middle) - panel_width / 2.0).clamp(left, right.max(left)), top, room))
}

fn on_key(_: &mut State, event: &KeyEvent, tx: &mut Tx) -> bool {
    match event.key {
        Key::Command('w') => tx.close_window(),
        Key::Command('q') => tx.quit(),
        _ => return false,
    }
    true
}

/// The bridge mark at 18 points for Retina. macOS colors it for the menu bar.
fn tray_icon() -> TrayIcon {
    let icon = TrayIcon::from_png(include_bytes!("../assets/menubar@2x.png")).expect("the bundled icon is a PNG");
    icon.point_size(18.0, 18.0).template(true)
}

fn lock(tray: &SharedTray) -> std::sync::MutexGuard<'_, Option<Tray>> {
    tray.lock().unwrap_or_else(PoisonError::into_inner)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The family in a font file's `name` table: record 16, or 1 where there is none.
    fn family(font: &[u8]) -> String {
        let short = |at: usize| usize::from(u16::from_be_bytes([font[at], font[at + 1]]));
        let table = (0..short(4)).map(|index| 12 + 16 * index).find(|at| font[*at..].starts_with(b"name")).unwrap();
        let names = short(table + 8) << 16 | short(table + 10);
        let records = (0..short(names + 2)).map(|index| names + 6 + 12 * index);
        let unicode: Vec<usize> = records.filter(|at| short(*at) == 3).collect();
        let named = |id: usize| unicode.iter().copied().find(|at| short(at + 6) == id);
        let record = named(16).or_else(|| named(1)).unwrap();
        let start = names + short(names + 4) + short(record + 10);
        let letters: Vec<u16> = (0..short(record + 8) / 2).map(|index| short(start + 2 * index) as u16).collect();
        String::from_utf16(&letters).unwrap()
    }

    #[test]
    fn the_window_clips_native_glass_and_its_shadow_to_the_panel_curve() {
        let options = panel_options();
        assert!(options.transparent && options.borderless);
        let native = options.extra.unwrap().native.unwrap();
        assert_eq!(native.corner_radius, Some(ui::RADIUS));
        assert!(!native.corner_curve_circular);
        assert_eq!(native.shadow, Some(true));
    }

    #[test]
    fn the_fonts_are_asked_for_by_their_own_names() {
        assert_eq!([family(FONTS[0]), family(FONTS[1])], [FAMILIES.0, FAMILIES.1]);
    }
}
