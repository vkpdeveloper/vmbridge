//! The parts of VM Bridge's admin API the app reads, as `packages/contracts` describes them. Every field has a
//! default, so the app keeps working with a VM Bridge a little older or newer than itself.

use serde::Deserialize;

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Overview {
    pub bridge: Bridge,
    pub providers: Vec<Provider>,
    pub default_provider: Option<String>,
    pub github: Option<GitHub>,
    pub agents: Vec<AgentProfile>,
    pub env: Vec<String>,
    pub settings: Settings,
    pub clients: Vec<Device>,
    pub connect_trouble: Option<ConnectTrouble>,
    pub vms: Vec<Vm>,
    pub projects: Vec<Project>,
    pub budget: Budget,
    pub capy: Option<Capy>,
}

impl Overview {
    /// The VMs Capy runs threads in. Only Capy puts them to sleep and deletes them.
    pub fn sandboxes(&self) -> &[CapySandbox] {
        self.capy.as_ref().map_or(&[], |capy| &capy.sandboxes)
    }

    pub fn has_row(&self, id: &str) -> bool {
        if let Some(id) = id.strip_prefix("capy:") { self.sandboxes().iter().any(|vm| vm.id == id) } else { self.vm(id).is_some() }
    }

    pub fn vm(&self, id: &str) -> Option<&Vm> {
        self.vms.iter().find(|vm| vm.id == id)
    }

    pub fn moving(&self, vm: &Vm) -> bool {
        if vm.r#move.as_ref().is_some_and(|m| !matches!(m.step.as_str(), "done" | "failed")) {
            return true;
        }
        let Some(source) = &vm.moving_from else { return false };
        let mut failed = false;
        for transfer in self.vms.iter().filter(|v| v.name == *source).filter_map(|v| v.r#move.as_ref()) {
            if !transfer.provider.is_empty() && transfer.provider != vm.provider {
                continue;
            }
            match transfer.step.as_str() {
                "failed" => failed = true,
                "done" => {}
                _ => return true,
            }
        }
        !failed
    }

    pub fn icon_urls(&self) -> impl Iterator<Item = std::borrow::Cow<'_, str>> {
        use std::borrow::Cow;
        let projects = self.projects.iter().filter_map(|project| match &project.icon {
            ProjectIcon::Image { url } => Some(Cow::Borrowed(url.as_str())),
            _ => None,
        });
        let sessions = self.vms.iter().flat_map(|vm| &vm.open_code_sessions);
        projects.chain(sessions.filter_map(|s| s.provider.as_ref()?.logo().map(Cow::Owned)))
    }

    pub fn project(&self, id: Option<&str>) -> Option<&Project> {
        let id = id?;
        self.projects.iter().find(|project| project.id == id)
    }
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(default)]
pub struct Capy {
    pub sandboxes: Vec<CapySandbox>,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CapySandbox {
    pub id: String,
    pub name: String,
    pub provider: String,
    pub provider_label: String,
    pub size_label: String,
    pub state: CapyState,
    /// Capy's ID of the dock it came through.
    pub dock: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CapyState {
    Running,
    Deleting,
    #[default]
    #[serde(other)]
    Asleep,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Bridge {
    pub version: String,
    pub update: Option<Update>,
    /// A restart changes its public address, so it does not update by itself.
    pub temporary_address: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Update {
    pub version: String,
    /// "dashboard" when VM Bridge can install it itself.
    pub how: String,
    pub installing: bool,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Provider {
    pub id: String,
    pub label: String,
    pub is_default: bool,
    pub default_idle_minutes: u32,
    pub setup: ProviderSetup,
    pub problem: Option<String>,
    pub sign_in: Option<ProviderSignIn>,
}

/// The snapshot new VMs start from.
#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProviderSetup {
    pub state: String,
    pub started_at: Option<i64>,
    /// A newer one is being made.
    pub updating_since: Option<i64>,
    /// Why making it failed.
    pub reason: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(default)]
pub struct ProviderSignIn {
    pub connected: bool,
    pub account: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GitHub {
    pub login: String,
    pub name: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AgentProfile {
    pub id: String,
    pub agent: String,
    pub method: String,
    pub name: String,
    pub detail: Option<String>,
    pub in_use: bool,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub machine_name: String,
    pub idle_minutes: u32,
    pub provider_idle_minutes: Option<std::collections::BTreeMap<String, u32>>,
    /// VM Bridge installs new releases by itself. None where it can't.
    pub auto_update: Option<bool>,
}

impl Settings {
    pub fn idle_for(&self, provider: &Provider) -> u32 {
        match &self.provider_idle_minutes {
            Some(times) => times.get(&provider.id).copied().unwrap_or(provider.default_idle_minutes),
            None => self.idle_minutes,
        }
    }
}

/// T3 keeps reaching VM Bridge but never connects.
#[derive(Clone, Copy, Debug, Default, PartialEq, Deserialize)]
#[serde(default)]
pub struct ConnectTrouble {
    pub since: i64,
    pub reads: u32,
}

/// A device paired with VM Bridge.
#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Device {
    pub id: String,
    pub name: String,
    pub created_at: i64,
    pub last_connected_at: Option<i64>,
    pub connected: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum VmState {
    Provisioning,
    Starting,
    Ready,
    Busy,
    Sleeping,
    Error,
    Gone,
    #[default]
    #[serde(other)]
    Unknown,
}

impl VmState {
    pub fn awake(self) -> bool {
        matches!(self, Self::Ready | Self::Busy)
    }

    pub fn settling(self) -> bool {
        matches!(self, Self::Provisioning | Self::Starting)
    }
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Vm {
    pub id: String,
    pub name: String,
    pub provider: String,
    pub provider_label: String,
    pub sandbox_id: Option<String>,
    pub named: bool,
    pub sleep_when_done: bool,
    pub moved_to: Option<String>,
    pub moving_from: Option<String>,
    pub workflows: Vec<String>,
    pub r#move: Option<VmMove>,
    pub distrusted: Option<serde::de::IgnoredAny>,
    pub full_disk: Option<serde::de::IgnoredAny>,
    pub size_label: String,
    /// A machine the user already has (SSH), which is released rather than deleted.
    pub existing_machine: bool,
    pub state: VmState,
    pub error: Option<String>,
    pub created_at: i64,
    pub last_activity_at: Option<i64>,
    pub sleeps_at: Option<i64>,
    pub projects: Vec<String>,
    pub sessions: Vec<T3Session>,
    pub open_code_sessions: Vec<OpenCodeSession>,
    pub t3_version: Option<String>,
    /// The T3 version it moves to once nothing runs on it.
    pub t3_update: Option<T3Update>,
    /// It has not got the current sign-ins and variables yet.
    pub update_pending: bool,
    /// It has not got the current skills yet.
    pub skills_pending: bool,
    pub stats: Option<Stats>,
    pub problem: Option<String>,
    pub spot_risk: Option<SpotRisk>,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(default)]
pub struct VmMove {
    pub provider: String,
    pub step: String,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(default)]
pub struct T3Update {
    pub installing: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(default)]
pub struct SpotRisk {
    pub level: String,
    pub reasons: Vec<String>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SessionState {
    Working,
    Starting,
    Approval,
    Input,
    Waiting,
    Failed,
    Done,
    #[default]
    #[serde(other)]
    Idle,
}

impl SessionState {
    pub fn needs_you(self) -> bool {
        matches!(self, Self::Approval | Self::Input)
    }

    /// Timed while it lasts, such as "Working 3m".
    pub fn ongoing(self) -> bool {
        matches!(self, Self::Working | Self::Starting | Self::Waiting)
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Deserialize)]
#[serde(default)]
pub struct Activity {
    pub state: SessionState,
    pub since: Option<i64>,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct T3Session {
    pub thread_id: String,
    pub title: String,
    pub project_id: Option<String>,
    pub model: Option<String>,
    pub agent: Option<SessionAgent>,
    pub activity: Activity,
    /// Settled or archived in T3, with nothing running. A VM Bridge from before it told says nothing, so all count as open.
    pub put_away: bool,
    pub pull_request: Option<PullRequest>,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(default)]
pub struct SessionAgent {
    /// "claude", "codex" or "opencode", when it has a logo.
    pub kind: Option<String>,
    pub name: String,
}

/// Who serves an OpenCode session's model. The ID names its logo.
#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(default)]
pub struct ModelProvider {
    pub id: String,
    pub name: String,
}

impl ModelProvider {
    /// Its logo on models.dev, the catalog OpenCode names providers by, as in the dashboard.
    pub fn logo(&self) -> Option<String> {
        let plain = |letter: char| letter.is_ascii_alphanumeric() || matches!(letter, '-' | '_' | '.');
        (!self.id.is_empty() && self.id.chars().all(plain)).then(|| format!("{MODEL_LOGOS}{}.svg", self.id))
    }
}

pub const MODEL_LOGOS: &str = "https://models.dev/logos/";

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct OpenCodeSession {
    pub id: String,
    pub title: String,
    pub project_id: Option<String>,
    pub provider: Option<ModelProvider>,
    pub model: Option<String>,
    pub activity: Activity,
    pub pull_request: Option<PullRequest>,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(default)]
pub struct PullRequest {
    pub number: u64,
    pub url: String,
    pub state: String,
}

/// The app a session runs in, and what it runs there.
#[derive(Clone, Copy)]
pub enum App<'a> {
    T3(Option<&'a SessionAgent>),
    OpenCode(Option<&'a ModelProvider>),
}

/// A T3 thread or an OpenCode session, whichever a VM runs, as the lists show them.
pub struct Session<'a> {
    pub id: &'a str,
    pub vm: &'a Vm,
    pub title: &'a str,
    pub project_id: Option<&'a str>,
    pub model: Option<&'a str>,
    pub app: App<'a>,
    pub activity: Activity,
    pub put_away: bool,
    pub pull_request: Option<&'a PullRequest>,
}

impl Vm {
    pub fn all_sessions(&self) -> impl Iterator<Item = Session<'_>> {
        let t3 = self.sessions.iter().map(|session| Session {
            id: &session.thread_id,
            vm: self,
            title: &session.title,
            project_id: session.project_id.as_deref(),
            model: session.model.as_deref(),
            app: App::T3(session.agent.as_ref()),
            activity: session.activity,
            put_away: session.put_away,
            pull_request: session.pull_request.as_ref(),
        });
        let opencode = self.open_code_sessions.iter().map(|session| Session {
            id: &session.id,
            vm: self,
            title: &session.title,
            project_id: session.project_id.as_deref(),
            model: session.model.as_deref(),
            app: App::OpenCode(session.provider.as_ref()),
            activity: session.activity,
            put_away: false,
            pull_request: session.pull_request.as_ref(),
        });
        t3.chain(opencode)
    }

    /// The sessions still in use, which the dashboard counts on a VM's card.
    pub fn open_sessions(&self) -> impl Iterator<Item = Session<'_>> {
        self.all_sessions().filter(|session| !session.put_away)
    }
}

/// Bytes used, of a total.
#[derive(Clone, Copy, Debug, Default, PartialEq, Deserialize)]
#[serde(default)]
pub struct Used {
    pub used: f64,
    pub total: f64,
}

impl Used {
    pub fn share(self) -> f32 {
        if self.total > 0.0 { (self.used / self.total) as f32 } else { 0.0 }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Stats {
    pub at: i64,
    pub memory: Option<Used>,
    /// Percent of the last seconds something waited for memory.
    pub memory_pressure: Option<f64>,
    pub cpu: Option<Cpu>,
    pub disk: Option<Used>,
    pub high_memory: bool,
    pub gpus: Vec<Gpu>,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(default)]
pub struct Gpu {
    pub name: String,
    pub usage: Option<f32>,
    pub memory: Option<Used>,
    /// In degrees Celsius.
    pub temperature: Option<f64>,
    pub power: Option<Power>,
}

/// In watts.
#[derive(Clone, Copy, Debug, Default, PartialEq, Deserialize)]
#[serde(default)]
pub struct Power {
    pub draw: f64,
    pub limit: Option<f64>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Deserialize)]
#[serde(default)]
pub struct Cpu {
    /// Share of all cores, 0 to 1.
    pub usage: f32,
    /// Not always whole: a container's limit may be 1.5.
    pub cores: f32,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Project {
    pub id: String,
    pub title: String,
    pub icon: ProjectIcon,
    pub url: String,
    pub branch: Option<String>,
    /// The VMs that hold it, its first one first.
    pub vm_ids: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum ProjectIcon {
    Image {
        url: String,
    },
    Monogram {
        text: String,
        color: String,
    },
    Emoji {
        emoji: String,
    },
    #[default]
    #[serde(other)]
    None,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Budget {
    pub monthly_usd: Option<f64>,
    pub stop_at_limit: bool,
    pub spent: Estimate,
    pub level: BudgetLevel,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BudgetLevel {
    #[default]
    Ok,
    Warning,
    Over,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Deserialize)]
#[serde(default)]
pub struct Estimate {
    pub amount: f64,
    /// Part of the time has no known price.
    pub partial: bool,
}

/// One line of VM Bridge's log.
#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Traffic {
    pub id: u64,
    pub at: i64,
    pub kind: String,
    pub operation: String,
    pub client_id: Option<String>,
    pub vm_id: Option<String>,
    pub status: Option<String>,
    pub reason: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(default)]
pub struct Notice {
    /// Notices with the same tag replace each other. A VM's use its id, and a new release's `UPDATE`.
    pub tag: String,
    pub title: String,
    pub body: String,
}

/// The tag of notices about a new release of VM Bridge.
pub const UPDATE: &str = "update";

#[derive(Deserialize)]
#[serde(try_from = "LiveFields")]
pub enum Live {
    Overview(Box<Overview>),
    Traffic(Traffic),
    Notice(Notice),
    Unknown,
}

#[derive(Deserialize)]
struct LiveFields {
    #[serde(rename = "type")]
    kind: String,
    overview: Option<Box<Overview>>,
    event: Option<Traffic>,
    #[serde(flatten)]
    notice: Notice,
}

impl TryFrom<LiveFields> for Live {
    type Error = &'static str;

    fn try_from(fields: LiveFields) -> Result<Self, Self::Error> {
        match fields.kind.as_str() {
            "overview" => fields.overview.map(Self::Overview).ok_or("missing overview"),
            "traffic" => fields.event.map(Self::Traffic).ok_or("missing traffic event"),
            "notice" => Ok(Self::Notice(fields.notice)),
            _ => Ok(Self::Unknown),
        }
    }
}

/// `GET /auth`, which needs no session.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Auth {
    pub authenticated: bool,
    pub has_password: bool,
}

/// A new pairing link, at every address VM Bridge can be reached on.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct Pairing {
    pub urls: Vec<PairingUrl>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct PairingUrl {
    pub kind: String,
    pub label: String,
    pub url: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stream_messages_are_typed_even_when_the_discriminator_is_last() {
        let read = serde_json::from_str::<Live>;
        let message = r#"{"overview":{"vms":[{"id":"one"}]},"type":"overview"}"#;
        assert!(matches!(read(message), Ok(Live::Overview(data)) if data.vm("one").is_some()));
        let message = r#"{"event":{"id":3,"kind":"http","clientId":"mac"},"type":"traffic"}"#;
        assert!(matches!(read(message), Ok(Live::Traffic(event)) if event.id == 3 && event.client_id.as_deref() == Some("mac")));
        let message = r#"{"tag":"disk-one","title":"Low disk","type":"notice","newField":true}"#;
        assert!(matches!(read(message), Ok(Live::Notice(n)) if n.tag == "disk-one" && n.title == "Low disk" && n.body.is_empty()));
        assert!(matches!(read(r#"{"type":"future","data":[2]}"#), Ok(Live::Unknown)));
        for invalid in [r#"{"type":"traffic"}"#, r#"{"type":"overview","event":{}}"#, r#"{"overview":{}}"#] {
            assert!(read(invalid).is_err());
        }
    }

    #[test]
    fn reads_what_vm_bridge_sends_and_what_it_does_not_know() {
        let sample: serde_json::Value = serde_json::from_str(include_str!("../tests/sample.json")).unwrap();
        let overview: Overview = serde_json::from_value(sample["overview"].clone()).unwrap();
        assert_eq!(overview.vms.iter().map(|vm| vm.all_sessions().count()).collect::<Vec<_>>(), [2, 1, 1, 0]);
        // Settled or archived sessions are not open. One that does not say is.
        assert_eq!(overview.vms.iter().map(|vm| vm.open_sessions().count()).collect::<Vec<_>>(), [2, 1, 0, 0]);
        assert_eq!(overview.sandboxes().iter().map(|sandbox| sandbox.state).collect::<Vec<_>>(), [CapyState::Running, CapyState::Asleep]);
        // A container's CPU limit need not be whole.
        assert_eq!(overview.vm("vm2").unwrap().stats.as_ref().unwrap().cpu.unwrap().cores, 1.5);
        let newer: Vm = serde_json::from_str(r#"{ "id": "vm9", "state": "hibernating", "brandNew": { "field": 1 } }"#).unwrap();
        assert_eq!(newer.state, VmState::Unknown);
    }
}
