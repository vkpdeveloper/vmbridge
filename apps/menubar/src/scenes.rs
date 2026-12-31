//! Sample states, for looking at each page without a VM Bridge: `cargo run -- --snap vms.png --scene vms`.

use serde_json::Value;

use crate::format::now_ms;
use crate::model::{BudgetLevel, ConnectTrouble, Gpu, Notice, PairingUrl, SpotRisk, Traffic, Used, VmState};
use crate::state::{Menu, Server, State, Status, Tab};

type Scene = (&'static str, fn(&mut State));

pub const ALL: &[Scene] = &[
    ("vms", live),
    ("daily", |state| {
        live(state);
        let server = &mut state.servers[0];
        server.notices.clear();
        let overview = server.overview.as_mut().unwrap();
        overview.capy = None;
        overview.vms[0].projects.truncate(1);
        let vm = &mut overview.vms[1];
        vm.state = crate::model::VmState::Ready;
        vm.update_pending = false;
        vm.t3_update = None;
    }),
    ("expanded", |state| {
        live(state);
        state.servers[0].notices.clear();
        state.expanded = Some("vm1".into());
    }),
    ("usage", |state| {
        live(state);
        state.menu = Some(Menu::Usage);
    }),
    ("low-disk", low_disk),
    ("disk-full", |state| {
        live(state);
        let vm = &mut state.servers[0].overview.as_mut().unwrap().vms[0];
        vm.state = VmState::Error;
        vm.error = Some("Disk full. Clear space and wake the VM again.".into());
        state.vm = Some(vm.id.clone());
    }),
    ("resources", |state| {
        low_disk(state);
        state.vm = Some("vm1".into());
    }),
    ("budget-warning", |state| {
        live(state);
        let budget = &mut state.servers[0].overview.as_mut().unwrap().budget;
        budget.level = BudgetLevel::Warning;
        budget.spent.amount = 42.0;
    }),
    ("budget-over", |state| {
        trouble(state);
        state.tab = Tab::Settings;
    }),
    ("all-alerts", |state| {
        trouble(state);
        state.menu = Some(Menu::Alerts);
    }),
    ("device-error", |state| {
        trouble(state);
        state.tab = Tab::Devices;
    }),
    ("account-error", |state| {
        trouble(state);
        state.tab = Tab::Secrets;
    }),
    ("failed-action", |state| {
        live(state);
        state.say("Could not wake build-box. The connection timed out.", true);
    }),
    ("spot-risk", |state| {
        live(state);
        let vm = state.servers[0].overview.as_mut().unwrap().vms.iter_mut().find(|vm| vm.provider == "aws").unwrap();
        vm.state = VmState::Ready;
        vm.spot_risk =
            Some(SpotRisk { level: "high".into(), reasons: vec!["AWS may reclaim this Spot instance soon. Save your work.".into()] });
        state.vm = Some(vm.id.clone());
    }),
    ("alerts", |state| {
        live(state);
        state.menu = Some(Menu::Alerts);
    }),
    ("new", |state| {
        live(state);
        state.menu = Some(Menu::NewVm);
    }),
    ("vm", |state| {
        live(state);
        state.vm = Some("vm1".into());
    }),
    ("waking", |state| {
        live(state);
        state.servers[0].overview.as_mut().unwrap().vms[1].state = VmState::Starting;
    }),
    ("vm-asleep", |state| {
        live(state);
        state.vm = Some("vm3".into());
    }),
    ("vm-delete", |state| {
        live(state);
        state.vm = Some("vm1".into());
        state.confirm = crate::ui::removal(state.overview().unwrap(), "vm1");
    }),
    ("short-confirm", |state| {
        live(state);
        state.room = 320.0;
        state.vm = Some("vm1".into());
        let mut confirm = crate::ui::removal(state.overview().unwrap(), "vm1").unwrap();
        confirm.title = "Delete the development machine for the accounts and subscriptions team?".into();
        confirm.text = format!("Its disk and any work that is not pushed are lost. It holds {}.", "development-repository, ".repeat(16));
        state.confirm = Some(confirm);
    }),
    ("capy", |state| {
        live(state);
        state.servers[0].notices.clear();
        state.servers[0].overview.as_mut().expect("just set").vms.truncate(1);
    }),
    ("servers", |state| {
        live(state);
        state.servers.push(Server::new("https://vmbridge.vaibhav.workers.dev".into()));
        state.menu = Some(Menu::Servers);
    }),
    ("sessions", |state| {
        live(state);
        state.tab = Tab::Sessions;
    }),
    ("secrets", |state| {
        live(state);
        state.tab = Tab::Secrets;
    }),
    ("secrets-add", |state| {
        live(state);
        state.tab = Tab::Secrets;
        state.open_env_form(None);
    }),
    ("devices", |state| {
        live(state);
        state.tab = Tab::Devices;
    }),
    ("secrets-edit", |state| {
        live(state);
        state.tab = Tab::Secrets;
        state.open_env_form(Some("DATABASE_URL".into()));
    }),
    ("default-provider", |state| {
        live(state);
        state.tab = Tab::Settings;
        state.menu = Some(Menu::DefaultProvider);
    }),
    ("settings", |state| {
        live(state);
        state.tab = Tab::Settings;
        state.say("Budget saved", false);
    }),
    ("pairing", |state| {
        live(state);
        state.tab = Tab::Devices;
        let url = "https://macbook.tail1234.ts.net/pair#token=ABCDEFGHJKLM".into();
        state.pairing = Some(PairingUrl { kind: "tailscale-https".into(), label: "Tailscale".into(), url });
    }),
    ("sign-in", |state| state.servers[0].status = Status::SignedOut(None)),
    ("sign-in-wrong", |state| state.servers[0].status = Status::SignedOut(Some("That password is not right.".into()))),
    ("connecting", |state| state.servers[0].status = Status::Connecting),
    ("setup", |state| state.servers[0].status = Status::NotSetUp),
    ("remote-offline", |state| {
        state.servers.push(Server::new("https://bridge.example.com".into()));
        state.current = 1;
        state.servers[1].status = Status::Offline("The connection timed out.".into());
    }),
    ("remote-sign-in", |state| {
        state.servers.push(Server::new("http://bridge.example.com".into()));
        state.current = 1;
        state.servers[1].status = Status::SignedOut(None);
    }),
    ("short-sign-in", |state| {
        state.room = 320.0;
        state.servers.push(Server::new("http://bridge.example.com".into()));
        state.current = 1;
        state.servers[1].status = Status::SignedOut(Some("That password is not right.".into()));
    }),
    ("reconnecting", |state| {
        live(state);
        offline(state);
    }),
    ("invalid-address", |state| {
        state.start_adding();
        state.fields.address.text = "invalid address".into();
        state.add_server();
    }),
    ("not-running", offline),
    ("offline-menu", |state| {
        offline(state);
        state.menu = Some(Menu::Servers);
    }),
    ("adding", |state| {
        live(state);
        state.start_adding();
    }),
    ("long", |state| {
        live(state);
        let overview = state.servers[0].overview.as_mut().expect("just set");
        let long = "a-very-long-name-that-goes-on-well-past-the-edge-of-the-panel-it-is-shown-in";
        let vm = &mut overview.vms[0];
        vm.name = long.into();
        vm.state = crate::model::VmState::Error;
        vm.error =
            Some(format!("AWS has no capacity for this instance right now. VM Bridge keeps trying and tells you when it is up. {long}"));
        vm.sessions[1].title = format!("Fix {long}");
        overview.projects.iter_mut().for_each(|project| project.title = long.into());
        state.servers.push(Server::new(format!("https://{long}.workers.dev")));
        state.current = 1;
        state.servers.swap(0, 1);
    }),
    ("empty", |state| {
        state.servers[0].status = Status::Online;
        state.servers[0].overview = Some(Default::default());
    }),
];

fn low_disk(state: &mut State) {
    live(state);
    let server = &mut state.servers[0];
    let vm = &mut server.overview.as_mut().unwrap().vms[0];
    let stats = vm.stats.as_mut().unwrap();
    let gib = 1_073_741_824.0;
    stats.disk = Some(Used { used: 37.6 * gib, total: 40.0 * gib });
    stats.memory = Some(Used { used: 15.4 * gib, total: 16.0 * gib });
    stats.high_memory = true;
    stats.memory_pressure = Some(14.5);
    stats.gpus = vec![Gpu { name: "RTX 4090".into(), usage: Some(0.94), temperature: Some(88.0), ..Gpu::default() }];
    server.notices = vec![(
        now_ms(),
        Notice {
            tag: format!("disk-{}", vm.id),
            title: format!("{} is low on disk space", vm.name),
            body: "2.4 GB is free. New threads go to other VMs until it has 3 GB.".into(),
        },
    )];
}

fn trouble(state: &mut State) {
    live(state);
    let server = &mut state.servers[0];
    server.notices.clear();
    let data = server.overview.as_mut().unwrap();
    data.budget.spent.amount = 51.0;
    data.budget.level = BudgetLevel::Over;
    data.budget.stop_at_limit = true;
    data.providers[0].problem = Some("Check the API key.".into());
    data.agents[0].error = Some("Sign in again.".into());
    data.agents[0].in_use = true;
    data.connect_trouble = Some(ConnectTrouble { reads: 4, since: now_ms() - 180_000 });
    server.log.push(Traffic {
        at: now_ms(),
        kind: "http".into(),
        client_id: Some(data.clients[0].id.clone()),
        status: Some("error".into()),
        reason: Some("Connection timed out".into()),
        ..Traffic::default()
    });
}

fn offline(state: &mut State) {
    state.servers[0].status = Status::Offline("Nothing is running there.".into());
}

fn live(state: &mut State) {
    let mut sample: Value = serde_json::from_str(include_str!("../tests/sample.json")).expect("the sample is JSON");
    from_now(&mut sample, now_ms());
    let server = &mut state.servers[0];
    server.status = Status::Online;
    server.overview = Some(serde_json::from_value(sample["overview"].take()).expect("the sample is an overview"));
    server.log = serde_json::from_value(sample["traffic"].take()).expect("the sample has a log");
    let notice = Notice {
        tag: "vm4".into(),
        title: "AWS is taking longer to start build-box".into(),
        body: "AWS has no room for it right now. VM Bridge keeps trying.".into(),
    };
    server.notices.push((now_ms(), notice));
}

/// The sample's times are in milliseconds from now.
fn from_now(value: &mut Value, now: i64) {
    match value {
        Value::Object(fields) => {
            for (name, value) in fields {
                match value.as_i64() {
                    Some(offset) if name.ends_with("At") || name == "at" || name == "since" => *value = (now + offset).into(),
                    _ => from_now(value, now),
                }
            }
        }
        Value::Array(values) => values.iter_mut().for_each(|value| from_now(value, now)),
        _ => {}
    }
}
