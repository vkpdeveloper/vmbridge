//! What the panel shows, and what its controls do.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use rune::{AppHandle, Image, ImageCache, TextEdit, Tx, Waker, login_item};
use rune_notify::{Notification, Permission};
use serde_json::{Value, json};
use ureq::http::Method;

use crate::alerts::{self, Goes, Highlight, News};
use crate::client;
use crate::format::now_ms;
use crate::link::{Event, Link};
use crate::model::{Notice, Overview, Pairing, PairingUrl, Settings, UPDATE};
use crate::saved::Saved;
use crate::traffic::Recent;
use crate::ui::logos;
use crate::updater;

/// Where VM Bridge listens unless it is started with --port.
pub const LOCAL: &str = "http://127.0.0.1:3774";

const TOAST_MS: i64 = 6_000;
/// Longer for what went wrong, which takes longer to read and act on.
const BAD_TOAST_MS: i64 = 12_000;
/// How long a notice stays at the top of the panel when nothing newer replaces it.
const NOTICE_MS: i64 = 30 * 60_000;
const UPDATE_RETRY: Duration = Duration::from_secs(30 * 60);

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Tab {
    #[default]
    Vms,
    Sessions,
    Secrets,
    Devices,
    Settings,
}

#[derive(Default, PartialEq, Eq)]
pub enum ReturnTo {
    #[default]
    Home,
    Session(String),
    Alerts,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum Status {
    #[default]
    Connecting,
    /// With why the last password failed.
    SignedOut(Option<String>),
    NotSetUp,
    Offline(String),
    Online,
}

pub struct Server {
    /// Its own, as the same address can be removed and added again while an answer is still on its way.
    pub id: u64,
    pub origin: String,
    pub status: Status,
    pub overview: Option<Overview>,
    pub log: Recent,
    pub icons: HashMap<String, Option<Image>>,
    /// VM Bridge's own notices, newest last, with when they came.
    pub notices: Vec<(i64, Notice)>,
    news: News,
    /// Signed out here. What its connection still brings from before is dropped.
    leaving: bool,
    sign_outs: u64,
    pending: usize,
    /// None in headless scenes, which talk to no server.
    pub link: Option<Link>,
}

impl Server {
    pub fn new(origin: String) -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        Self {
            id: NEXT.fetch_add(1, Ordering::Relaxed),
            origin,
            status: Status::Connecting,
            overview: None,
            log: Recent::default(),
            icons: HashMap::new(),
            notices: Vec::new(),
            news: News::default(),
            leaving: false,
            sign_outs: 0,
            pending: 0,
            link: None,
        }
    }

    fn clear_session(&mut self, status: Status) {
        self.status = status;
        self.overview = None;
        self.log = Recent::default();
        self.icons.clear();
        self.notices.clear();
        self.news = News::default();
        self.pending = 0;
        self.sign_outs += 1;
    }

    pub fn local(&self) -> bool {
        self.origin == LOCAL
    }

    /// Whether it is reached at an address only this Mac has, on any port.
    pub fn loopback(&self) -> bool {
        client::loopback(client::host(&self.origin))
    }

    pub fn name(&self) -> &str {
        if self.local() { "This Mac" } else { client::name(&self.origin) }
    }

    pub fn alert_count(&self, now: i64) -> usize {
        self.overview.as_ref().map_or(0, |overview| alerts::count(overview, &self.log, now))
    }

    pub fn highlights(&self, now: i64) -> Vec<Highlight> {
        self.overview.as_ref().map(|overview| alerts::highlights(overview, &self.log, now)).unwrap_or_default()
    }

    pub fn shown_notices(&self, now: i64) -> impl Iterator<Item = &Notice> {
        self.notices.iter().rev().filter(move |(at, _)| now - at < NOTICE_MS).map(|(_, notice)| notice)
    }
}

/// A request to VM Bridge.
#[derive(Clone, Debug, PartialEq)]
pub struct Call {
    pub method: Method,
    pub path: String,
    pub body: Option<Value>,
    /// Said once it worked.
    pub done: Option<String>,
}

impl Call {
    pub fn post(path: impl Into<String>, body: Value) -> Self {
        Self { method: Method::POST, path: path.into(), body: Some(body), done: None }
    }

    pub fn put(path: impl Into<String>, body: Value) -> Self {
        Self { method: Method::PUT, ..Self::post(path, body) }
    }

    pub fn delete(path: impl Into<String>) -> Self {
        Self { method: Method::DELETE, path: path.into(), body: None, done: None }
    }

    pub fn done(mut self, said: impl Into<String>) -> Self {
        self.done = Some(said.into());
        self
    }
}

/// Asked before something that cannot be undone.
#[derive(Clone, Debug, PartialEq)]
pub struct Confirm {
    pub machine: Option<Machine>,
    pub title: String,
    pub text: String,
    pub action: &'static str,
    pub act: Act,
}

/// What a confirmed question does.
#[derive(Clone, Debug, PartialEq)]
pub enum Act {
    Call(Call),
    SignOut,
    RemoveServer,
}

/// Which ways the open page can still scroll.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Pager {
    pub up: bool,
    pub down: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Machine {
    pub vm: String,
    pub provider: String,
    pub sandbox: Option<String>,
    pub created_at: i64,
}

impl Confirm {
    fn valid_for(&self, overview: &Overview) -> bool {
        let Some(machine) = &self.machine else { return true };
        crate::ui::removal(overview, &machine.vm).as_ref() == Some(self)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Menu {
    Servers,
    Usage,
    Alerts,
    NewVm,
    DefaultProvider,
}

pub struct Toast {
    pub text: String,
    pub bad: bool,
    pub until: i64,
}

#[derive(Default)]
pub struct Fields {
    pub address: TextEdit,
    pub password: TextEdit,
    pub env_name: TextEdit,
    pub env_value: TextEdit,
    pub device: TextEdit,
    pub budget: TextEdit,
}

pub struct State {
    pub app: Option<AppHandle<State>>,
    pub saved: Saved,
    pub servers: Vec<Server>,
    pub current: usize,
    pub tab: Tab,
    pub home: Tab,
    pub expanded: Option<String>,
    pub sessions_at: f32,
    /// Nothing for a page that fits.
    pub pager: Option<Pager>,
    opener: Option<rune::ScrollAnchor>,
    pub return_to: ReturnTo,
    /// The VM whose details are open.
    pub vm: Option<String>,
    /// How far the list of VMs is scrolled, to come back to from a VM opened there. Nothing for one opened elsewhere.
    pub list_at: Option<f32>,
    /// What a clicked notification was about, to show with the server's next overview.
    awaited: Option<String>,
    /// The form that adds a server is open.
    pub adding: bool,
    pub address_error: Option<String>,
    /// The form that adds a variable, or changes the named one, is open.
    pub env_form: Option<Option<String>>,
    pub fields: Fields,
    pub signing_in: bool,
    #[cfg(test)]
    pub(crate) recorded_calls: Vec<Call>,
    pub menu: Option<Menu>,
    pub confirm: Option<Confirm>,
    pub toast: Option<Toast>,
    /// Private values the user pressed to see.
    pub revealed: HashSet<String>,
    pub pairing: Option<PairingUrl>,
    pub permission: Permission,
    asked: bool,
    /// The app updates itself, or waits to try again after a failure.
    updating: bool,
    pub opens_at_login: bool,
    /// Whether the panel shows.
    pub open: bool,
    pub detail_tab_order: bool,
    /// The most height the panel can take on its screen.
    pub room: f32,
    pub images: Option<ImageCache>,
    pub logos: HashMap<&'static str, Image>,
}

impl State {
    pub fn new(app: Option<AppHandle<State>>) -> Self {
        let saved = Saved::open();
        let servers: Vec<Server> = std::iter::once(LOCAL.to_owned()).chain(saved.servers()).map(Server::new).collect();
        let current = saved.current().and_then(|origin| servers.iter().position(|server| server.origin == origin)).unwrap_or(0);
        Self {
            app,
            saved,
            servers,
            current,
            tab: Tab::default(),
            home: Tab::Vms,
            expanded: None,
            sessions_at: 0.0,
            pager: None,
            opener: None,
            return_to: ReturnTo::Home,
            vm: None,
            list_at: None,
            awaited: None,
            adding: false,
            address_error: None,
            env_form: None,
            fields: Fields { password: TextEdit::default().secure(), env_value: TextEdit::default().secure(), ..Fields::default() },
            signing_in: false,
            #[cfg(test)]
            recorded_calls: Vec::new(),
            menu: None,
            confirm: None,
            toast: None,
            revealed: HashSet::new(),
            pairing: None,
            permission: Permission::NotDetermined,
            asked: false,
            updating: false,
            opens_at_login: false,
            open: false,
            detail_tab_order: false,
            room: crate::ui::SIZE.1,
            images: None,
            logos: HashMap::new(),
        }
    }

    pub fn load_logos(&mut self, waker: Waker) {
        let cache = ImageCache::new(waker);
        self.logos = logos::all().map(|(name, bytes)| (name, logos::load(&cache, name, bytes))).collect();
        self.images = Some(cache);
    }

    pub fn server(&self) -> &Server {
        &self.servers[self.current]
    }

    pub fn overview(&self) -> Option<&Overview> {
        self.server().overview.as_ref()
    }

    /// Connects every server. Their threads report back through the app's handle.
    pub fn connect(&mut self) {
        for index in 0..self.servers.len() {
            self.open_link(index);
        }
    }

    fn open_link(&mut self, index: usize) {
        let Some(app) = self.app.clone() else { return };
        let id = self.servers[index].id;
        let origin = &self.servers[index].origin;
        let link = Link::open(origin, self.saved.signed_out(origin), self.notifies(), move |event| {
            app.update_if(move |state, tx| state.receive_from_link(id, event, tx));
        });
        self.servers[index].link = Some(link);
    }

    fn receive_from_link(&mut self, id: u64, event: Event, tx: &mut Tx) -> bool {
        self.receive(id, event, tx) && self.open
    }

    pub fn receive(&mut self, id: u64, event: Event, tx: &mut Tx) -> bool {
        let Some(index) = self.servers.iter().position(|server| server.id == id) else { return false };
        let shown = index == self.current;
        if self.servers[index].leaving {
            match event {
                Event::SignedOut(_) | Event::NotSetUp | Event::Offline(_) => self.servers[index].leaving = false,
                _ => return false,
            }
        }
        let picker = self.menu == Some(Menu::Servers);
        let home = shown && !self.adding && self.vm.is_none();
        let devices = picker || home && matches!(self.tab, Tab::Vms | Tab::Sessions | Tab::Devices);
        let activity = self.vm.as_deref().filter(|_| shown && !self.adding);
        let server = &mut self.servers[index];
        let first_overview = server.overview.is_none() && matches!(event, Event::Overview(_));
        if first_overview || matches!(event, Event::Online) {
            self.saved.set_signed_out(&server.origin, false);
            if shown {
                self.signing_in = false;
                self.fields.password.clear();
            }
        }
        match event {
            Event::Icon(url, bytes, kind) => {
                let Some(images) = &self.images else { return false };
                let Some(slot @ None) = server.icons.get_mut(&url) else { return false };
                let image = if kind.split(';').next().unwrap_or("").trim().eq_ignore_ascii_case("image/svg+xml") {
                    images.svg(bytes, 20.0, 2.0)
                } else {
                    images.load_scaled(bytes, 20.0, 2.0)
                };
                *slot = Some(image);
                return shown
                    && !self.adding
                    && (self.vm.is_some() || self.tab == Tab::Sessions || (self.tab == Tab::Vms && self.expanded.is_some()));
            }
            Event::Log(log) => {
                let changed =
                    (devices && !server.log.same_failures(&log)) || activity.is_some_and(|vm| server.log.for_vm(vm).ne(log.for_vm(vm)));
                server.log = log;
                return changed;
            }
            Event::Traffic(event) => {
                let visible = if event.kind == "http" { devices } else { activity.is_some_and(|vm| server.log.affects_vm(&event, vm)) };
                return server.log.push(event) && visible;
            }
            Event::Notice(notice) => {
                let now = now_ms();
                self.notify(index, std::slice::from_ref(&notice));
                let notices = &mut self.servers[index].notices;
                notices.retain(|(at, old)| now - at < NOTICE_MS && old.tag != notice.tag);
                notices.push((now, notice));
                let visible = home && self.tab == Tab::Vms;
                if self.open && visible {
                    tx.animated();
                }
                return visible;
            }
            Event::SignedOut(_) | Event::NotSetUp => {
                let was_connected = server.overview.is_some();
                let status = if let Event::SignedOut(reason) = event { Status::SignedOut(reason) } else { Status::NotSetUp };
                server.clear_session(status);
                if shown {
                    tx.cancel_pointer();
                    self.signing_in = false;
                    if was_connected || self.pairing.is_some() {
                        self.reset_dashboard(true);
                    }
                }
            }
            Event::Offline(reason) => {
                server.status = Status::Offline(reason);
                if shown {
                    self.signing_in = false;
                }
            }
            Event::Online => server.status = Status::Online,
            Event::Overview(overview) => {
                let before = server.notices.len();
                if overview.bridge.update.is_none() {
                    server.notices.retain(|(_, notice)| notice.tag != UPDATE);
                }
                if server.overview.as_ref() == Some(&overview) {
                    let dismissed = before != server.notices.len();
                    let opened = shown && self.awaited.take().is_some_and(|tag| self.open_notice(&tag, tx));
                    return opened || (home && dismissed);
                }
                let now = now_ms();
                // VM Bridge says why a VM waits in its own words, just before the overview shows it.
                let explained = |vm: &str| server.notices.iter().any(|(at, said)| said.tag == vm && now - at < 10_000);
                let news = server.news.since(server.overview.as_ref(), &overview, explained);
                if shown && self.expanded.as_deref().is_some_and(|id| !overview.has_row(id)) {
                    self.expanded = None;
                }
                if shown && self.confirm.as_ref().is_some_and(|confirm| !confirm.valid_for(&overview)) {
                    self.confirm = None;
                }
                if shown && self.vm.as_deref().is_some_and(|id| overview.vm(id).is_none()) {
                    self.vm = None;
                    self.menu = None;
                    self.confirm = None;
                    self.return_to = ReturnTo::Home;
                    tx.focus_when_shown(crate::ui::tab_key(self.tab), false);
                }
                let mut icons = HashMap::with_capacity(server.icons.len());
                for url in overview.icon_urls() {
                    if let Some((key, image)) = server.icons.remove_entry(url.as_ref()) {
                        icons.insert(key, image);
                    } else if !icons.contains_key(url.as_ref()) {
                        icons.insert(url.into_owned(), None);
                    }
                }
                server.icons = icons;
                server.overview = Some(*overview);
                if first_overview && shown && self.open {
                    self.want_permission();
                }
                self.notify(index, &news);
                if shown && let Some(about) = self.awaited.take() {
                    self.open_notice(&about, tx);
                }
            }
        }
        if self.open && shown {
            tx.animated();
        }
        self.update_app();
        shown || picker
    }

    /// Brings this app up to date once a VM Bridge on another machine runs a newer release than before.
    fn update_app(&mut self) {
        if self.updating || cfg!(debug_assertions) {
            return;
        }
        let Some(app) = self.app.clone() else { return };
        let versions = self.app_updates();
        if versions.is_empty() {
            return;
        }
        self.updating = true;
        std::thread::spawn(move || {
            // One may not be out yet, while another is.
            let updated = versions.into_iter().find(|version| updater::run(version));
            if updated.is_none() {
                std::thread::sleep(UPDATE_RETRY);
            }
            app.update(move |state, _| {
                state.updating = false;
                if let Some(version) = updated {
                    state.saved.set_up_to_date_with(&version);
                } else {
                    state.update_app();
                }
            });
        });
    }

    /// The releases this app could be brought up to. None while a VM Bridge on this Mac runs, or may: it updates the app with itself.
    fn app_updates(&self) -> Vec<String> {
        if self.servers.iter().any(|server| server.loopback() && matches!(server.status, Status::Connecting | Status::Online)) {
            return Vec::new();
        }
        let have = self.saved.up_to_date_with();
        let versions =
            self.servers.iter().filter(|server| !server.loopback()).filter_map(|server| Some(&server.overview.as_ref()?.bridge.version));
        versions.filter(|version| updater::newer(version, have.as_deref())).cloned().collect()
    }

    /// Whether VM Bridge leaves its notifications on this Mac to this app. Turned off here they stay off, but while macOS
    /// does not let this app show them, VM Bridge does.
    fn notifies(&self) -> bool {
        !self.saved.notifications() || self.permission == Permission::Allowed
    }

    fn notify(&self, index: usize, notices: &[Notice]) {
        if notices.is_empty() || !self.saved.notifications() || self.permission != Permission::Allowed {
            return;
        }
        let server = &self.servers[index];
        for notice in notices {
            let mut shown = Notification::new(format!("{}/{}", server.origin, notice.tag), &notice.title)
                .body(&notice.body)
                .info("server", &server.origin)
                .info("vm", &notice.tag);
            if !server.local() {
                shown = shown.group(&server.origin);
            }
            rune_notify::post(&shown);
        }
        // They may have been turned off in System Settings since the panel last opened. VM Bridge then shows the next one.
        if let Some(app) = &self.app {
            read_permission(app);
        }
    }

    pub fn set_permission(&mut self, permission: Permission) -> bool {
        if self.permission == permission {
            return false;
        }
        self.permission = permission;
        self.tell_notifies();
        true
    }

    /// Has macOS ask the user, when the panel first opens or notifications are turned on here. Opening it asks at most once a
    /// launch, as a dismissed question stays undetermined.
    fn want_permission(&mut self) {
        if self.asked || !self.saved.notifications() || self.permission != Permission::NotDetermined {
            return;
        }
        let Some(app) = self.app.clone() else { return };
        self.asked = true;
        rune_notify::request_permission(move |permission| app.update_if(move |state, _| state.set_permission(permission)));
    }

    pub fn set_notifications(&mut self, on: bool) {
        self.saved.set_notifications(on);
        self.tell_notifies();
        self.asked = false;
        self.want_permission();
        if on && self.permission == Permission::Denied {
            let _ = rune_notify::open_settings();
        }
    }

    fn tell_notifies(&self) {
        let on = self.notifies();
        for link in self.servers.iter().filter_map(|server| server.link.as_ref()) {
            link.set_notifies(on);
        }
    }

    /// The login item's state is asked for, and changed, off the main thread: the system may take a while.
    pub fn set_opens_at_login(&mut self, on: bool) {
        self.opens_at_login = on;
        let Some(app) = self.app.clone() else { return };
        std::thread::spawn(move || {
            let failure = login_item::set_enabled(on).err();
            let on = login_item::status().is_enabled();
            app.update(move |state, _| {
                state.opens_at_login = on;
                if let Some(failure) = failure {
                    state.say(failure.to_string(), true);
                }
            });
        });
    }

    // Moving around.

    pub fn show_tab(&mut self, tab: Tab) {
        if matches!(tab, Tab::Vms | Tab::Sessions) {
            self.home = tab;
        }
        self.tab = tab;
        self.return_to = ReturnTo::Home;
        self.vm = None;
        self.awaited = None;
        self.menu = None;
        self.env_form = None;
    }

    pub fn remember_row(&self, list: &'static str, key: String, tx: &mut Tx) {
        tx.read_anchors(list, 16, move |state: &mut State, anchors, _| {
            state.opener = anchors.into_iter().find(|anchor| anchor.key == key);
        });
    }

    pub fn show_vm(&mut self, id: String) {
        self.opener = None;
        self.awaited = None;
        // A fresh reading of its memory, CPU and disk. VM Bridge never wakes a VM for it.
        if self.overview().and_then(|overview| overview.vm(&id)).is_some_and(|vm| vm.state.awake()) {
            self.quietly(Call { method: Method::GET, path: format!("/vms/{id}/stats"), body: None, done: None });
        }
        self.detail_tab_order = false;
        self.vm = Some(id);
    }

    pub fn has_session(&self, vm: &str, id: &str) -> bool {
        self.overview().and_then(|data| data.vm(vm)).is_some_and(|vm| vm.all_sessions().any(|session| session.id == id))
    }

    pub fn close_vm(&mut self, tx: &mut Tx) {
        let Some(vm) = self.vm.take() else { return };
        match &self.return_to {
            ReturnTo::Alerts => self.return_home(tx),
            ReturnTo::Session(id) => {
                if self.has_session(&vm, id) {
                    if let Some(anchor) = self.opener.take() {
                        tx.scroll_to_anchor(anchor);
                    } else {
                        self.restore_scroll(tx);
                        tx.scroll_key_to(format!("session-{id}"), 120.0);
                    }
                    tx.focus_when_shown(format!("session-{id}"), false);
                } else {
                    self.restore_scroll(tx);
                    tx.focus_when_shown(crate::ui::tab_key(self.tab), false);
                }
                self.return_to = ReturnTo::Home;
            }
            ReturnTo::Home => {
                let key = format!("vm-{vm}");
                if let Some(anchor) = self.opener.take() {
                    tx.scroll_to_anchor(anchor);
                } else if let Some(at) = self.list_at {
                    tx.scroll_to_instant("vms-page", 0.0, at);
                } else {
                    tx.scroll_key_to(format!("unit-{vm}"), 120.0);
                }
                tx.focus_when_shown(key, false);
            }
        }
    }

    pub fn return_home(&mut self, tx: &mut Tx) {
        let tab = self.home;
        let alerts = self.return_to == ReturnTo::Alerts;
        self.show_tab(tab);
        self.restore_scroll(tx);
        if alerts && self.server().alert_count(now_ms()) != 0 {
            self.menu = Some(Menu::Alerts);
        }
        tx.focus_when_shown(crate::ui::tab_key(tab), false);
    }

    pub fn restore_scroll(&self, tx: &mut Tx) {
        let (page, at) =
            if self.tab == Tab::Sessions { ("sessions-page", self.sessions_at) } else { ("vms-page", self.list_at.unwrap_or_default()) };
        tx.scroll_to_instant(page, 0.0, at);
    }

    pub fn follow(&mut self, destination: &Goes, tx: &mut Tx) {
        let (tab, row) = match destination {
            Goes::Vm(id) => {
                self.menu = None;
                self.show_vm(id.clone());
                return;
            }
            Goes::Device(id) => (Tab::Devices, format!("device-{id}")),
            Goes::Provider(id) => (Tab::Secrets, format!("account-{id}")),
            Goes::Agent(id) => (Tab::Secrets, format!("agent-{id}")),
            Goes::Settings => (Tab::Settings, "budget-section".into()),
            Goes::Addresses => return,
        };
        self.show_tab(tab);
        tx.scroll_key_to(row, 16.0);
    }

    fn open_notice(&mut self, tag: &str, tx: &mut Tx) -> bool {
        let Some(data) = self.overview() else { return false };
        let vm = data
            .vm(tag)
            .or_else(|| {
                let id = tag.strip_prefix("disk-").or_else(|| tag.strip_prefix("move-")).or_else(|| tag.strip_suffix(":memory"))?;
                data.vm(id)
            })
            .or_else(|| {
                let project = data.project(tag.strip_prefix("init:"))?;
                let [id] = project.vm_ids.as_slice() else { return None };
                data.vm(id)
            });
        if let Some(vm) = vm {
            self.show_vm(vm.id.clone());
        } else if tag == UPDATE {
            tx.scroll_key_to("vm-bridge", 0.0);
        } else if tag == "budget" {
            self.follow(&Goes::Settings, tx);
        } else if data.providers.iter().any(|provider| provider.id == tag) {
            self.follow(&Goes::Provider(tag.into()), tx);
        } else {
            return false;
        }
        true
    }

    pub fn show_notice(&mut self, origin: &str, tag: &str, tx: &mut Tx) {
        let Some(index) = self.servers.iter().position(|server| server.origin == origin) else { return };
        tx.cancel_pointer();
        self.show_server(index);
        self.restore_scroll(tx);
        if tag == UPDATE {
            self.show_tab(Tab::Settings);
        }
        if !self.open_notice(tag, tx) {
            self.awaited = Some(tag.to_owned());
        }
    }

    pub fn dismiss(&mut self, tag: &str) {
        self.servers[self.current].notices.retain(|(_, notice)| notice.tag != tag);
    }

    /// The panel opened: shows what is true now rather than when the stream last spoke.
    pub fn opened(&mut self, tx: &mut Tx) {
        self.open = true;
        self.detail_tab_order = false;
        // The arrow keys work at once, without Tab first.
        if self.overview().is_some() && !self.adding {
            tx.focus_when_shown(if self.vm.is_some() { "vm-back" } else { crate::ui::tab_key(self.tab) }, false);
        }
        // Takes the caret if the password is asked for, now or once the server has answered.
        self.fields.password.focused = true;
        self.want_permission();
        for link in self.servers.iter().filter_map(|server| server.link.as_ref()) {
            link.refresh();
        }
    }

    // Servers.

    fn reset_dashboard(&mut self, clear_drafts: bool) {
        self.expanded = None;
        self.sessions_at = 0.0;
        self.list_at = None;
        self.opener = None;
        self.pairing = None;
        self.confirm = None;
        self.toast = None;
        self.revealed.clear();
        if clear_drafts {
            self.fields.budget.clear();
            self.fields.device.clear();
        }
        self.close_env_form();
        self.show_tab(Tab::Vms);
    }

    pub fn show_server(&mut self, index: usize) {
        self.reset_dashboard(self.current != index);
        self.current = index;
        self.adding = false;
        self.signing_in = false;
        self.fields.password.clear();
        self.saved.set_current(&self.servers[index].origin);
        if self.open {
            self.want_permission();
        }
    }

    pub fn start_adding(&mut self) {
        self.menu = None;
        self.adding = true;
        self.address_error = None;
        self.fields.address.clear();
    }

    pub fn add_server(&mut self) {
        let Some(origin) = client::origin(&self.fields.address.text) else {
            self.address_error = Some("Enter the address you open its dashboard at.".into());
            return;
        };
        if let Some(index) = self.servers.iter().position(|server| server.origin == origin) {
            self.show_server(index);
            return;
        }
        self.servers.push(Server::new(origin));
        let index = self.servers.len() - 1;
        self.save_servers();
        self.open_link(index);
        self.show_server(index);
    }

    pub fn remove_server(&mut self) {
        if self.server().local() {
            return;
        }
        let server = self.servers.remove(self.current);
        self.saved.set_signed_out(&server.origin, true);
        if let Some(link) = server.link {
            link.close();
        }
        self.save_servers();
        self.show_server(0);
    }

    fn save_servers(&mut self) {
        let added: Vec<&str> = self.servers.iter().filter(|server| !server.local()).map(|server| server.origin.as_str()).collect();
        self.saved.set_servers(&added);
    }

    pub fn sign_in(&mut self) {
        let password = self.fields.password.text.clone();
        if password.is_empty() || self.signing_in {
            return;
        }
        self.signing_in = true;
        if let Some(link) = &self.server().link {
            link.sign_in(password);
        }
    }

    pub fn ask_to_sign_out(&mut self) {
        self.confirm = Some(Confirm {
            machine: None,
            title: format!("Sign out of {}?", self.server().name()),
            text: "You will need the password to sign in again.".into(),
            action: "Sign out",
            act: Act::SignOut,
        });
    }

    pub fn ask_to_remove_server(&mut self) {
        self.confirm = Some(Confirm {
            machine: None,
            title: format!("Remove {}?", self.server().name()),
            text: "You will need its address and password to add it again.".into(),
            action: "Remove",
            act: Act::RemoveServer,
        });
    }

    pub fn sign_out(&mut self) {
        self.reset_dashboard(true);
        self.fields.password.clear();
        self.signing_in = false;
        let current = self.current;
        let server = &mut self.servers[current];
        server.clear_session(Status::SignedOut(None));
        self.saved.set_signed_out(&server.origin, true);
        if let Some(link) = &server.link {
            server.leaving = true;
            link.sign_out();
        }
    }

    pub fn retry(&mut self) {
        if let Some(link) = &self.server().link {
            link.refresh();
        }
    }

    // Requests.

    pub fn say(&mut self, text: impl Into<String>, bad: bool) {
        self.toast = Some(Toast { text: text.into(), bad, until: now_ms() + if bad { BAD_TOAST_MS } else { TOAST_MS } });
    }

    pub fn busy(&self) -> bool {
        self.server().pending > 0
    }

    pub fn call(&mut self, call: Call) {
        self.request(call, |_, _| {});
    }

    fn quietly(&self, call: Call) {
        let Some(link) = self.server().link.clone() else { return };
        std::thread::spawn(move || {
            let _ = link.client.call(call.method, &call.path, call.body);
        });
    }

    /// Sends a request, then runs `then` with its answer. A failure shows at the bottom of the panel. Neither happens once
    /// another server is shown or this one was signed out of.
    fn request(&mut self, call: Call, then: impl FnOnce(&mut State, Value) + Send + 'static) {
        #[cfg(test)]
        if self.app.is_none() {
            self.recorded_calls.push(call);
            return;
        }
        self.send(
            move |client| client.call(call.method, &call.path, call.body),
            move |state, value| {
                if let Some(done) = call.done {
                    state.say(done, false);
                }
                then(state, value);
            },
        );
    }

    fn send(
        &mut self,
        run: impl FnOnce(&client::Client) -> Result<Value, client::Failure> + Send + 'static,
        then: impl FnOnce(&mut State, Value) + Send + 'static,
    ) {
        let (Some(app), Some(link)) = (self.app.clone(), self.server().link.clone()) else { return };
        self.servers[self.current].pending += 1;
        let visit = self.visit();
        std::thread::spawn(move || {
            let answer = run(&link.client);
            // The event stream brings the change too, but not through every proxy.
            link.refresh();
            app.update(move |state, _| {
                if !state.finish_request(visit) {
                    return;
                }
                match answer {
                    Ok(value) => then(state, value),
                    Err(failure) => state.say(failure.to_string(), true),
                }
            });
        });
    }

    fn finish_request(&mut self, visit: (u64, u64)) -> bool {
        let Some(server) = self.servers.iter_mut().find(|s| (s.id, s.sign_outs) == visit) else { return false };
        server.pending -= 1;
        self.visit() == visit
    }

    /// The server shown, for as long as it stays signed in.
    pub fn visit(&self) -> (u64, u64) {
        (self.server().id, self.server().sign_outs)
    }

    /// Which form is open, and for which server. A paste can be answered after another one opens.
    pub fn form_shown(&self) -> impl PartialEq + Clone + use<> {
        (self.visit(), self.adding, self.env_form.clone())
    }

    pub fn on_server<F: Fn(&mut Self) + 'static>(&self, action: F) -> impl Fn(&mut Self, &mut Tx) + use<F> {
        let visit = self.visit();
        move |state, _| {
            if state.visit() == visit {
                action(state);
            }
        }
    }

    pub fn save_env(&mut self) {
        let Some(changing) = &self.env_form else { return };
        let name = changing.clone().unwrap_or_else(|| self.fields.env_name.text.trim().to_owned());
        if name.is_empty() || self.busy() {
            return;
        }
        let value = self.fields.env_value.text.clone();
        // One request for any name, so the name never has to be part of an address.
        let said = format!("{name} saved. VMs get it as soon as nothing is running on them");
        let call = Call::put("/env", json!({ "vars": { &name: value } })).done(said);
        let sent = self.env_draft();
        self.request(call, move |state, _| {
            if state.env_draft() == sent {
                state.close_env_form();
            }
        });
    }

    /// The open form and what is typed in it. Another one may be open by the time a save is answered.
    fn env_draft(&self) -> (Option<Option<String>>, String, String) {
        (self.env_form.clone(), self.fields.env_name.text.clone(), self.fields.env_value.text.clone())
    }

    pub fn open_env_form(&mut self, name: Option<String>) {
        self.env_form = Some(name);
        self.fields.env_name.clear();
        self.fields.env_value.clear();
    }

    pub fn close_env_form(&mut self) {
        self.env_form = None;
        self.fields.env_name.clear();
        self.fields.env_value.clear();
    }

    /// What a new device is called when nothing is typed.
    pub fn next_device_name(&self) -> String {
        let devices = self.overview().map_or(&[][..], |data| &data.clients);
        let mut number = devices.len() + 1;
        while devices.iter().any(|device| *device.name == *format!("Device {number}")) {
            number += 1;
        }
        format!("Device {number}")
    }

    pub fn pair(&mut self) {
        // Enter pressed twice must not make two links.
        if self.busy() {
            return;
        }
        let typed = self.fields.device.text.trim();
        let name = if typed.is_empty() { self.next_device_name() } else { typed.to_owned() };
        let sent = self.fields.device.text.clone();
        self.request(Call::post("/pairing", json!({ "name": name, "manageLinks": true })), move |state, value| {
            clear_sent(&mut state.fields.device, &sent);
            state.pairing = serde_json::from_value::<Pairing>(value).ok().and_then(best_address);
        });
    }

    pub fn check_for_updates(&mut self) {
        self.request(Call::post("/update/check", json!({})), |state, answer| {
            // An update that was found shows in the next overview. An older VM Bridge does not say what it found.
            match answer["checked"].as_bool() {
                Some(true) if answer["available"].is_null() => state.say("VM Bridge is up to date", false),
                Some(false) => state.say("Could not check for updates. Try again in a minute", true),
                _ => {}
            }
        });
    }

    pub fn set_idle(&mut self, provider: Option<&str>, displayed: u32, minutes: u32) {
        if self.busy() {
            return;
        }
        let Some(data) = self.overview() else { return };
        let settings = &data.settings;
        match (provider, &settings.provider_idle_minutes) {
            (Some(id), Some(times)) => {
                let Some(provider) = data.providers.iter().find(|provider| provider.id == id) else { return };
                if settings.idle_for(provider) != displayed {
                    return;
                }
                let previous = times.get(id).copied();
                #[cfg(test)]
                if self.app.is_none() {
                    let body = client::idle_update(settings.clone(), id, previous, minutes).unwrap();
                    self.call(Call::put("/settings", body));
                    return;
                }
                let (id, before) = (id.to_owned(), settings.clone());
                self.send(
                    move |client| client.set_idle(&id, previous, minutes),
                    move |state, answer| state.settings_saved(&before, answer),
                );
            }
            (None, None) if settings.idle_minutes == displayed => {
                let before = settings.clone();
                self.request(Call::put("/settings", json!({ "idleMinutes": minutes })), move |state, answer| {
                    state.settings_saved(&before, answer);
                });
            }
            _ => {}
        }
    }

    /// Shows what was saved before the next overview comes, so another click starts from it. Settings that changed since
    /// `before` came in an overview, which may be newer than this answer.
    fn settings_saved(&mut self, before: &Settings, answer: Value) {
        let current = self.current;
        if let (Some(overview), Ok(saved)) = (&mut self.servers[current].overview, serde_json::from_value(answer))
            && overview.settings == *before
        {
            overview.settings = saved;
        }
    }

    pub fn save_budget(&mut self) {
        if self.busy() {
            return;
        }
        let sent = self.fields.budget.text.clone();
        let typed = sent.trim().trim_start_matches('$').to_owned();
        // Saving an empty field must not take the budget away.
        if typed.is_empty() {
            return;
        }
        let monthly = typed.parse::<f64>().ok().filter(|usd| usd.is_finite()).map_or(Value::String(typed), |usd| json!(usd));
        self.request(Call::put("/budget", json!({ "monthlyUsd": monthly })).done("Budget saved"), move |state, _| {
            clear_sent(&mut state.fields.budget, &sent);
        });
    }

    pub fn confirmed(&mut self) {
        let Some(confirm) = self.confirm.take() else { return };
        match confirm.act.clone() {
            Act::SignOut => self.sign_out(),
            Act::RemoveServer => self.remove_server(),
            Act::Call(call) => {
                if self.overview().is_some_and(|data| confirm.valid_for(data))
                    && confirm.machine.as_ref().is_none_or(|machine| self.vm.as_ref() == Some(&machine.vm))
                {
                    self.call(call);
                }
            }
        }
    }

    /// Drops what has run its time. True when something did.
    pub fn expire(&mut self, now: i64) -> bool {
        let done = self.toast.as_ref().is_some_and(|toast| toast.until <= now);
        if done {
            self.toast = None;
        }
        done
    }
}

/// Reads whether notifications are allowed, which can change in System Settings at any time.
pub fn read_permission(app: &AppHandle<State>) {
    let app = app.clone();
    rune_notify::permission(move |permission| app.update_if(move |state, _| state.set_permission(permission)));
}

/// Clears a field once its text is saved, unless something else was typed since.
fn clear_sent(field: &mut TextEdit, sent: &str) {
    if field.text == sent {
        field.clear();
    }
}

/// The address most devices can reach, as the dashboard orders them.
fn best_address(pairing: Pairing) -> Option<PairingUrl> {
    const REACH: [&str; 8] = ["public", "cloudflare", "worker", "tailscale-https", "tailscale-dns", "tailscale", "lan", "local"];
    pairing.urls.into_iter().min_by_key(|url| REACH.iter().position(|kind| *kind == url.kind).unwrap_or(REACH.len()))
}

#[cfg(test)]
mod tests {
    use rune::{Env, Runtime};

    use super::*;
    use crate::ui;

    #[test]
    fn a_closed_panel_applies_updates_and_reopens_with_only_current_data() {
        let mut panel = Runtime::new(State::new(None), ui::view, ui::SIZE, Env::new(true, 2.0));
        panel.update(|state, tx| {
            let server = state.server().id;
            let mut data = Overview::default();
            data.vms.push(crate::model::Vm { id: "removed".into(), ..Default::default() });
            let icon = || crate::model::Project { icon: crate::model::ProjectIcon::Image { url: "/icon".into() }, ..Default::default() };
            data.projects = vec![icon(), icon()];
            assert!(!state.receive_from_link(server, Event::Overview(Box::new(data.clone())), tx));
            assert_eq!(state.server().icons.len(), 1);
            state.opened(tx);
            assert!(!state.receive_from_link(server, Event::Overview(Box::new(data)), tx));
            state.show_vm("removed".into());
            state.open = false;
            assert!(!state.receive_from_link(server, Event::Overview(Box::default()), tx));
            assert!(state.server().icons.is_empty());
            assert!(state.vm.is_none());
            state.opened(tx);
        });
        panel.frame(1.0 / 60.0);
        assert!(panel.elements().iter().any(|el| el.key.as_deref() == Some("tab-vms")));
        assert!(!panel.elements().iter().any(|el| el.key.as_deref() == Some("vm-page")));
    }

    #[test]
    fn traffic_invalidates_only_pages_with_changed_information() {
        let mut panel = Runtime::new(State::new(None), ui::view, ui::SIZE, Env::new(true, 2.0));
        panel.update(|state, tx| {
            let server = state.server().id;
            let http = |status: &str| {
                Event::Traffic(crate::model::Traffic {
                    kind: "http".into(),
                    status: Some(status.into()),
                    client_id: Some("tablet".into()),
                    at: now_ms(),
                    ..Default::default()
                })
            };
            let activity =
                || Event::Traffic(crate::model::Traffic { kind: "system".into(), vm_id: Some("box".into()), ..Default::default() });
            state.show_tab(Tab::Sessions);
            assert!(!state.receive(server, http("ok"), tx));
            assert!(state.receive(server, http("error"), tx));
            assert!(state.receive(server, http("ok"), tx));
            assert!(!state.receive(server, activity(), tx));
            state.show_vm("box".into());
            assert!(state.receive(server, activity(), tx));
            assert_eq!(state.server().log.for_vm("box").count(), 2);
            assert!(!state.receive(
                server,
                Event::Traffic(crate::model::Traffic { kind: "provider".into(), vm_id: Some("elsewhere".into()), ..Default::default() }),
                tx
            ));
            assert_eq!(state.server().log.for_vm("elsewhere").count(), 1);
            assert!(state.receive(server, Event::Log(Recent::default()), tx));
            assert!(!state.receive(server, Event::Log(Recent::default()), tx));
            assert!(!state.receive(server, http("error"), tx));
            assert!(state.server().log.failing("tablet", now_ms()).is_some());
            state.show_tab(Tab::Devices);
            assert!(state.receive(server, http("ok"), tx));
            let other = Server::new("https://another.example.com".into());
            let id = other.id;
            state.servers.push(other);
            assert!(!state.receive(id, Event::Overview(Box::default()), tx));
            assert!(state.servers[1].overview.is_some());
            state.menu = Some(Menu::Servers);
            assert!(state.receive(id, http("error"), tx));
            state.servers.pop();
            assert!(!state.receive(id, Event::Online, tx));
        });
    }

    #[test]
    fn a_notification_opens_its_vm_once_the_server_has_answered() {
        let mut panel = Runtime::new(State::new(None), ui::view, ui::SIZE, Env::new(true, 2.0));
        let overview = || {
            let vm = |id: &str| json!({ "id": id, "name": id, "state": "ready" });
            let overview = json!({ "vms": [vm("vm1"), vm("vm2")] });
            Event::Overview(Box::new(serde_json::from_value(overview).unwrap()))
        };
        panel.update(|state, tx| state.show_notice(LOCAL, "vm1", tx));
        assert_eq!(panel.state.vm, None);
        panel.update_if(move |state, tx| state.receive(state.servers[0].id, overview(), tx));
        assert_eq!(panel.state.vm.as_deref(), Some("vm1"));

        panel.update(|state, tx| {
            state.servers[0].overview.as_mut().unwrap().vms.pop();
            state.show_notice(LOCAL, "move-vm2", tx);
        });
        assert_eq!(panel.state.vm, None);
        panel.update_if(move |state, tx| state.receive(state.server().id, overview(), tx));
        assert_eq!(panel.state.vm.as_deref(), Some("vm2"));

        // Someone who has moved on since stays where they are.
        let mut after = |moves_on: fn(&mut State)| {
            panel.update(move |state, tx| {
                state.servers[0].overview = None;
                state.show_notice(LOCAL, "vm1", tx);
                moves_on(state);
            });
            panel.update_if(move |state, tx| state.receive(state.servers[0].id, overview(), tx));
            panel.state.vm.clone()
        };
        assert_eq!(after(|state| state.show_tab(Tab::Settings)), None);
        assert_eq!(after(|state| state.show_vm("vm2".into())).as_deref(), Some("vm2"));
    }

    #[test]
    fn an_update_notification_opens_the_settings_and_its_notice_goes_with_the_update() {
        let mut panel = Runtime::new(State::new(None), ui::view, ui::SIZE, Env::new(true, 2.0));
        panel.update(|state, tx| {
            let notice = Notice { tag: UPDATE.into(), title: "VM Bridge 2.0.0 is available".into(), body: String::new() };
            state.receive(state.servers[0].id, Event::Notice(notice), tx);
            state.show_notice(LOCAL, UPDATE, tx);
        });
        assert_eq!(panel.state.tab, Tab::Settings);
        let mut overview = |update: Value| {
            let overview = serde_json::from_value(json!({ "bridge": { "version": "1.0.0", "update": update } })).unwrap();
            panel.update_if(move |state, tx| state.receive(state.servers[0].id, Event::Overview(Box::new(overview)), tx));
            (panel.state.tab, panel.state.servers[0].notices.len())
        };
        assert_eq!(overview(json!({ "version": "2.0.0" })), (Tab::Settings, 1));
        assert_eq!(overview(Value::Null), (Tab::Settings, 0));
    }

    #[test]
    fn a_vm_bridge_on_this_mac_is_known_on_any_port() {
        let loopback = |origin: &str| Server::new(origin.into()).loopback();
        assert!(loopback(LOCAL) && loopback("http://127.0.0.1:4000") && loopback("http://localhost:4000"));
        assert!(!loopback("https://vm.example.com") && !loopback("http://192.168.1.4:3774"));
    }

    #[test]
    fn the_app_follows_another_machine_only_while_no_vm_bridge_runs_here() {
        let mut state = State::new(None);
        let overview = |version: &str| serde_json::from_value(json!({ "bridge": { "version": version } })).unwrap();
        for (origin, version) in
            [("http://localhost:4000", "3.0.0"), ("https://a.example.com", "2.1.0"), ("https://b.example.com", "2.0.0")]
        {
            state.servers.push(Server::new(origin.into()));
            state.servers.last_mut().unwrap().overview = overview(version);
        }
        let offline = || Status::Offline(String::new());
        for (default_port, other_port, updates) in [
            (Status::Connecting, offline(), vec![]),
            (offline(), Status::Online, vec![]),
            (Status::NotSetUp, offline(), vec!["2.1.0", "2.0.0"]),
        ] {
            state.servers[0].status = default_port;
            state.servers[1].status = other_port;
            assert_eq!(state.app_updates(), updates);
        }
        state.saved.set_up_to_date_with("2.0.0");
        assert_eq!(state.app_updates(), ["2.1.0"]);
    }

    #[test]
    fn vm_bridge_only_notifies_when_the_app_is_on_but_not_allowed_to() {
        let mut state = State::new(None);
        for (on, permission, leaves_it_to_the_app) in [
            (true, Permission::Allowed, true),
            (true, Permission::Denied, false),
            (true, Permission::NotDetermined, false),
            (false, Permission::Allowed, true),
            (false, Permission::Denied, true),
        ] {
            state.saved.set_notifications(on);
            state.permission = permission;
            assert_eq!(state.notifies(), leaves_it_to_the_app, "on: {on}, {permission:?}");
        }
    }

    #[test]
    fn signing_out_drops_the_device_link_and_answers_on_their_way() {
        let mut panel = Runtime::new(State::new(None), ui::view, ui::SIZE, Env::new(true, 2.0));
        let sign_outs: [fn(&mut State, &mut Tx); 2] = [
            |state, _| state.sign_out(),
            |state, tx| {
                state.receive(state.servers[0].id, Event::SignedOut(None), tx);
            },
        ];
        for sign_out in sign_outs {
            panel.state.pairing = Some(PairingUrl::default());
            let before = panel.state.visit();
            panel.update(sign_out);
            assert!(panel.state.pairing.is_none());
            assert_ne!(panel.state.visit(), before);
        }
    }

    #[test]
    fn a_successful_login_clears_the_password_before_traffic_arrives() {
        let mut panel = Runtime::new(State::new(None), ui::view, ui::SIZE, Env::new(true, 2.0));
        panel.update(|state, tx| {
            state.fields.password.text = "typed".into();
            state.sign_in();
            state.receive(state.server().id, Event::Overview(Box::default()), tx);
            assert!(state.fields.password.text.is_empty() && !state.signing_in);
            state.fields.password.text = "typed".into();
            state.sign_out();
            assert!(state.fields.password.text.is_empty() && !state.signing_in);
        });
    }

    #[test]
    fn a_saved_sleep_timer_shows_before_the_next_overview() {
        let mut state = State::new(None);
        state.servers[0].overview = Some(Overview::default());
        let shown = |state: &State| state.overview().unwrap().settings.provider_idle_minutes.as_ref().unwrap()["boat"];
        let before = Settings::default();
        state.settings_saved(&before, json!({ "providerIdleMinutes": { "boat": 35 } }));
        assert_eq!(shown(&state), 35);
        // Someone else's change came in an overview before this answer.
        state.settings_saved(&before, json!({ "providerIdleMinutes": { "boat": 40 } }));
        assert_eq!(shown(&state), 35);
    }

    #[test]
    fn pending_requests_belong_to_one_signed_in_server() {
        let mut state = State::new(None);
        state.servers.push(Server::new("https://other.example".into()));
        let first = state.visit();
        state.servers[0].pending = 1;
        state.show_server(1);
        assert!(!state.busy());
        state.servers[1].pending = 1;
        assert!(!state.finish_request(first));
        assert!(state.busy());
        state.show_server(0);
        assert!(!state.busy());
        state.servers[0].pending = 1;
        state.sign_out();
        assert!(!state.busy());
        state.servers[0].pending = 1;
        assert!(!state.finish_request(first));
        assert!(state.busy());
        assert!(state.finish_request(state.visit()));
        assert!(!state.busy());
    }

    #[test]
    fn signing_out_is_remembered_until_the_next_sign_in() {
        let mut panel = Runtime::new(State::new(None), ui::view, ui::SIZE, Env::new(true, 2.0));
        assert!(!panel.state.saved.signed_out(LOCAL));
        panel.update(|state, _| state.sign_out());
        assert!(panel.state.saved.signed_out(LOCAL));
        panel.update_if(|state, tx| state.receive(state.servers[0].id, Event::Online, tx));
        assert!(!panel.state.saved.signed_out(LOCAL));
        // A server that was removed asks for its password when it is added again.
        panel.update(|state, _| {
            state.fields.address.text = "vm.example.com".into();
            state.add_server();
            state.remove_server();
        });
        assert!(panel.state.saved.signed_out("https://vm.example.com"));
    }

    #[test]
    fn a_saved_field_keeps_what_was_typed_since() {
        let mut field = TextEdit::default();
        field.text = "laptop".into();
        clear_sent(&mut field, "lap");
        assert_eq!(field.text, "laptop");
        clear_sent(&mut field, "laptop");
        assert_eq!(field.text, "");
    }
}
