use rune::tok::{TextStyle, motion};
use rune::{
    Color, Cursor, El, Icon, Image, SurfaceFit, SystemMaterial, TextEdit, Transition, Tx, col, el, icon, row, spacer, text, text_input,
};

use rune_kit::ScrollBarStyle;

use super::icons;
use super::logos;
use super::moves;
use crate::model::{App, BudgetLevel, ProjectIcon, SessionAgent, SessionState, VmState};
use crate::state::State;

thread_local! {
    static REDUCE_TRANSPARENCY: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static DARK: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static MORE_CONTRAST: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

pub fn appearance(dark: bool, reduced: bool, more_contrast: bool) {
    MORE_CONTRAST.set(more_contrast);
    REDUCE_TRANSPARENCY.set(reduced);
    DARK.set(dark);
}

pub fn adaptive(light: u32, dark: u32) -> Color {
    Color::srgb(if DARK.get() { dark } else { light })
}

pub fn background() -> Color {
    adaptive(0xf3f5fa, 0x202126)
}
pub fn foreground() -> Color {
    adaptive(0x17181c, 0xf7f8fb)
}
pub fn muted_text() -> Color {
    if MORE_CONTRAST.get() { adaptive(0x2a2d34, 0xe6e8ee) } else { adaptive(0x474b55, 0xc6c9d2) }
}
pub fn faint() -> Color {
    if MORE_CONTRAST.get() { muted_text() } else { adaptive(0x595f6a, 0xb2b6c0) }
}
/// The example in an empty field, dimmer than anything typed.
fn hint_text() -> Color {
    if MORE_CONTRAST.get() { faint() } else { adaptive(0x5f6570, 0x9a9fab) }
}
pub fn card() -> Color {
    Color::WHITE.alpha(if DARK.get() { 0.07 } else { 0.46 })
}
pub fn glass(view: El, radius: f32, fallback: Color) -> El {
    let surface = view.radius(radius).continuous_corners().fill(fallback);
    if REDUCE_TRANSPARENCY.get() { surface } else { surface.system_material(SystemMaterial::Glass) }
}

/// A hairline around a surface. Glass draws its own edge, and solid fills have none.
pub fn edged(view: El) -> El {
    if REDUCE_TRANSPARENCY.get() || MORE_CONTRAST.get() { view.border(1.0, line()) } else { view }
}

pub fn floating(view: El, radius: f32) -> El {
    let surface = glass(view, radius, adaptive(0xffffff, 0x34363d));
    if REDUCE_TRANSPARENCY.get() {
        return edged(surface).shadow(6.0, 24.0, Color::BLACK.alpha(if DARK.get() { 0.45 } else { 0.18 }));
    }
    let surface = surface.shadow(3.0, 12.0, Color::BLACK.alpha(0.16));
    surface.backdrop_blur(18.0).child(
        el().key("surface-tint")
            .pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))
            .radius(radius)
            .continuous_corners()
            .fill(background().alpha(0.32))
            .inert()
            .a11y_hidden(),
    )
}

pub fn glass_field(input: El) -> El {
    glass(col(), 17.0, background()).child(input.radius(17.0))
}

pub fn inset() -> Color {
    if DARK.get() { Color::BLACK.alpha(0.26) } else { Color::BLACK.alpha(0.055) }
}
pub fn primary() -> Color {
    adaptive(0x005bc4, 0x73baff)
}
pub fn accent() -> Color {
    foreground().alpha(0.09)
}
pub fn muted() -> Color {
    foreground().alpha(0.06)
}
pub fn line() -> Color {
    foreground().alpha(if MORE_CONTRAST.get() { 0.6 } else { 0.11 })
}
/// Around a text field, plain enough to show where to click.
fn field_edge() -> Color {
    if MORE_CONTRAST.get() { line() } else { adaptive(0x8b909b, 0x7d818c) }
}
/// A switch that is off, still plain to see against its card.
fn switch_off() -> Color {
    adaptive(0x82868f, 0x82868f)
}
pub fn destructive() -> Color {
    adaptive(0xbb2529, 0xff8884)
}
pub fn success() -> Color {
    adaptive(0x087744, 0x5ae49c)
}
pub fn warning() -> Color {
    adaptive(0x935000, 0xffc365)
}
pub fn selected() -> Color {
    Color::WHITE.alpha(if DARK.get() { 0.18 } else { 0.92 })
}

pub const BODY: TextStyle = TextStyle::new(13.0, 400.0).lh(18.0);
pub const STRONG: TextStyle = TextStyle::new(13.0, 590.0).lh(18.0);
pub const TITLE: TextStyle = TextStyle::new(15.0, 600.0).lh(20.0);
pub const SMALL: TextStyle = TextStyle::new(12.0, 400.0).lh(16.0);
pub const SMALL_STRONG: TextStyle = TextStyle::new(12.0, 550.0).lh(16.0);
pub const MONO: TextStyle = TextStyle::new(12.0, 400.0).lh(16.0).mono();

pub fn say(words: impl rune::IntoTextStr, style: TextStyle, color: Color) -> El {
    text(words).font(style).color(color)
}

pub fn glyph(image: &'static Icon, size: f32, color: Color) -> El {
    icon(image, size).color(color).a11y_hidden()
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Look {
    Primary,
    Secondary,
    Ghost,
    Destructive,
    ConfirmDestructive,
}

/// A button with a label, and an icon before it. `on` false greys it out.
pub fn button<M>(
    key: impl rune::IntoMemoKey,
    label: &str,
    image: Option<&'static Icon>,
    look: Look,
    on: bool,
    press: impl rune::IntoPressHandler<M>,
) -> El {
    let (fill, hover, color) = match look {
        _ if !on => (muted(), muted(), faint()),
        Look::Primary => (primary(), adaptive(0x0054b8, 0x8cc7ff), adaptive(0xffffff, 0x091b33)),
        Look::Secondary => (accent(), foreground().alpha(0.14), foreground()),
        Look::Ghost => (Color::TRANSPARENT, accent(), foreground()),
        Look::Destructive => (accent(), destructive().alpha(0.16), destructive()),
        Look::ConfirmDestructive => (Color::srgb(0xc32d32), Color::srgb(0xb11f26), Color::WHITE),
    };
    let mut button = row().key(key).role("button").label(label).h(32.0).px(12.0).gap(6.0).center().radius(17.0).fill(fill).focus_ring(
        2.0,
        1.0,
        primary(),
    );
    if MORE_CONTRAST.get() && !matches!(look, Look::Ghost) {
        button = button.border(1.0, line());
    }
    if let Some(image) = image {
        button = button.child(glyph(image, 15.0, color));
    }
    button = button.child(say(label, STRONG, color));
    if !on {
        return button.disabled(true);
    }
    button.focusable(true).cursor(Cursor::Pointer).hover_fill(hover).press_scale(0.98).on_press(press)
}

/// Shows whenever there is more to see, whatever the Mac's own setting, and is wide enough to grab.
pub fn scroll_bar() -> ScrollBarStyle {
    ScrollBarStyle::neutral(DARK.get())
        .always_visible()
        .width(8.0)
        .thumb(faint())
        .thumb_hover(muted_text())
        .thumb_press(foreground())
        .min_thumb(40.0)
}

pub fn icon_button<M>(key: impl rune::IntoMemoKey, image: &'static Icon, label: &str, press: impl rune::IntoPressHandler<M>) -> El {
    icon_control(key, label, press).focus_ring(2.0, 0.0, primary()).child(glyph(image, 16.0, muted_text()))
}

pub fn toolbar_button<M>(key: &'static str, image: &'static Icon, label: &str, press: impl rune::IntoPressHandler<M>) -> El {
    edged(glass(icon_control(key, label, press), 16.0, card())).focus_ring(2.0, 0.0, primary()).child(glyph(image, 18.0, foreground()))
}

fn icon_control<M>(key: impl rune::IntoMemoKey, label: &str, press: impl rune::IntoPressHandler<M>) -> El {
    el().key(key)
        .role("button")
        .label(label)
        .help(label)
        .size(32.0, 32.0)
        .center()
        .radius(16.0)
        .focusable(true)
        .cursor(Cursor::Pointer)
        .hover_fill(accent())
        .press_scale(0.96)
        .on_press(press)
}

fn switch(key: &'static str, label: &str, on: bool, flip: impl Fn(&mut State, &mut Tx) + 'static) -> El {
    let knob = el().key(format!("{key}-knob")).size(20.0, 20.0).radius(10.0).fill(Color::WHITE).absolute(if on { 18.0 } else { 2.0 }, 2.0);
    el().key(key)
        .role("switch")
        .label(label)
        .checked(on)
        .focusable(true)
        .focus_ring(2.0, 1.0, primary())
        .cursor(Cursor::Pointer)
        .size(40.0, 24.0)
        .radius(12.0)
        .fill(if on { primary() } else { switch_off() })
        .motion(motion::MORPH)
        .press_scale(0.97)
        .on_press(flip)
        .child(knob)
}

/// A one-line text field. `edit` says which of the state's fields it is, and `submit` is what Enter does.
pub fn field(
    key: &'static str,
    label: &str,
    value: &TextEdit,
    hint: &str,
    bad: bool,
    edit: impl for<'a> Fn(&'a mut State) -> &'a mut TextEdit + 'static,
    submit: impl Fn(&mut State, &mut Tx) + 'static,
) -> El {
    let input = text_input(value, BODY)
        .key(key)
        .label(label)
        .placeholder(hint, hint_text())
        .color(foreground())
        .caret(foreground(), primary().alpha(0.4))
        .single_line()
        // The padding is the input's own, so a click anywhere in the box lands in it.
        .px(12.0)
        .py(8.0)
        .grow(1.0)
        .min_w(0.0)
        .on_edit(edit)
        // On the input itself: Rune ignores it on the box around one.
        .on_submit(submit);
    let field = row()
        .key(format!("{key}-field"))
        .h(34.0)
        .items_center()
        .radius(12.0)
        .continuous_corners()
        // Grey on a light page would look switched off.
        .fill(if DARK.get() { inset() } else { Color::WHITE })
        .focus_ring_for(key, 2.0, 1.0, primary())
        .child(input);
    field.border(1.0, if bad { destructive() } else { field_edge() })
}

/// Fills an empty field from the clipboard with a click, for anyone who would rather not type. `put` gets the text as it
/// was copied, spaces included.
pub fn paste(state: &State, key: &'static str, into: &TextEdit, put: impl Fn(&mut State, &str) + Copy + 'static) -> Option<El> {
    into.text.is_empty().then(|| {
        let form = state.form_shown();
        icon_button(format!("{key}-paste"), &icons::PASTE, "Paste", move |_: &mut State, tx: &mut Tx| {
            let form = form.clone();
            tx.focus(key, false);
            // macOS may ask before it answers.
            tx.read_clipboard(move |state: &mut State, content, _| {
                if state.form_shown() != form {
                    return;
                }
                match content.text().trim_matches(['\r', '\n']) {
                    text if text.trim().is_empty() => state.say("Nothing to paste", true),
                    // The field would drop the line breaks and join the lines.
                    text if text.contains(['\r', '\n']) => state.say("Only one line can be pasted here", true),
                    text => put(state, text),
                }
            });
        })
        .mr(1.0)
    })
}

pub fn budget_color(level: BudgetLevel) -> Color {
    match level {
        BudgetLevel::Ok => primary(),
        BudgetLevel::Warning => warning(),
        BudgetLevel::Over => destructive(),
    }
}

pub fn dot(color: Color) -> El {
    el().size(7.0, 7.0).radius(3.5).fill(color)
}

pub fn badge(words: impl rune::IntoTextStr, color: Color) -> El {
    pill().child(say(words, SMALL_STRONG, color))
}

pub fn pill() -> El {
    row().h(20.0).px(8.0).gap(6.0).center().radius(10.0).fill(muted())
}

/// The two lines at the right of a list's row, level with the two on its left.
pub fn trailing(first: El, second: Option<El>) -> El {
    col().items_end().gap(3.0).child(row().h(18.0).items_center().child(first)).child(row().h(16.0).items_center().children(second))
}

/// A titled group. The title sits outside the card, as on the dashboard's pages.
pub fn section(title: &str, trailing: Option<El>, content: El) -> El {
    col().gap(8.0).child(section_header(title, trailing)).child(content)
}

pub fn section_header(title: &str, trailing: Option<El>) -> El {
    let mut head = row().min_h(20.0).items_center().child(say(title, SMALL_STRONG, muted_text()).role("heading")).child(spacer());
    if let Some(trailing) = trailing {
        head = head.child(trailing);
    }
    head
}

/// One bordered box, for content that is not rows.
pub fn boxed(content: El) -> El {
    col().padding(12.0).radius(10.0).fill(card()).border(1.0, line()).child(content)
}

/// What a group says when it holds nothing.
pub fn nothing(words: &str) -> El {
    rows([row().h(44.0).px(12.0).items_center().child(say(words, BODY, muted_text()))])
}

/// Rows in one bordered box, split by lines.
pub fn rows(rows: impl IntoIterator<Item = El>) -> El {
    let mut card = col().radius(10.0).fill(card()).border(1.0, line()).clip_rounded(10.0);
    for (index, row) in rows.into_iter().enumerate() {
        if index > 0 {
            card = card.child(el().h(1.0).fill(line()));
        }
        card = card.child(row);
    }
    card
}

/// One line of a card: its words, then what is on the right.
pub fn setting(title: impl rune::IntoTextStr, detail: Option<String>, control: El) -> El {
    entry(title, detail.map(|detail| say(detail, SMALL, muted_text()).truncate()), control)
}

/// A `setting` with a switch. The whole line flips it, which is easier to hit than the switch. To VoiceOver
/// there is only the switch.
pub fn toggle(
    state: &State,
    key: &'static str,
    title: &str,
    detail: Option<String>,
    on: bool,
    flip: impl Fn(&mut State) + Copy + 'static,
) -> El {
    setting(title, detail, switch(key, title, on, state.on_server(flip)))
        .role("none")
        .cursor(Cursor::Pointer)
        .on_press(state.on_server(flip))
}

/// A `setting` whose second line is more than grey words.
pub fn entry(title: impl rune::IntoTextStr, detail: Option<El>, control: El) -> El {
    let words = col().grow(1.0).min_w(0.0).gap(1.0).child(say(title, BODY, foreground()).truncate()).children(detail);
    row().min_h(44.0).px(12.0).py(8.0).gap(12.0).items_center().child(words).child(control)
}

/// Something others may see on a shared screen, such as an email address: hidden until it is pressed, as in the dashboard.
pub fn private(state: &State, owner: &str, value: &str) -> El {
    let shown = state.revealed.contains(value);
    let label = format!("{} {owner} account", if shown { "Hide" } else { "Show" });
    // Comes into focus, as the dashboard's unblurs.
    let words = say(if shown { value } else { "••••••••" }, SMALL, muted_text())
        .key(if shown { "shown" } else { "hidden" })
        .truncate()
        .transition(Transition::blur_replace());
    let value = value.to_owned();
    row()
        .role("button")
        .label(&label)
        .help(label)
        .shrink()
        // Easier to hit than its line is tall, without making the line taller.
        .h(32.0)
        .my(-8.0)
        .items_center()
        .radius(4.0)
        .focusable(true)
        .focus_ring(2.0, 1.0, primary())
        .cursor(Cursor::Pointer)
        .on_press(move |state: &mut State| {
            if !state.revealed.remove(&value) {
                state.revealed.insert(value.clone());
            }
        })
        .child(words)
}

pub fn empty(words: &str, detail: Option<&str>) -> El {
    let detail = detail.map(|detail| say(detail, SMALL, muted_text()).wrap().align(rune::Align::Center));
    col().py(28.0).px(16.0).gap(3.0).items_center().child(say(words, STRONG, foreground())).children(detail)
}

pub fn message(image: &'static Icon, color: Color) -> El {
    row().px(12.0).py(9.0).gap(9.0).items_center().radius(12.0).continuous_corners().fill(color.alpha(0.1)).child(glyph(image, 16.0, color))
}

pub fn problem(words: &str) -> El {
    message(&icons::ALERT, destructive()).child(say(words, BODY, foreground()).grow(1.0).min_w(0.0).wrap())
}

/// A label, its value, and a bar for how full it is.
pub fn meter(label: &str, value: String, share: f32, high: bool) -> El {
    let share = share.clamp(0.0, 1.0);
    let color = if high || share >= 0.9 {
        destructive()
    } else if share >= 0.75 {
        warning()
    } else {
        success()
    };
    let value = moves::reading(&format!("meter-{label}"), &value, SMALL, foreground());
    let words = row().justify_between().items_center().child(say(label, BODY, muted_text())).child(value);
    let bar = el().h(4.0).w_full().radius(2.0).fill(accent()).child(moves::fill(el().h(4.0).w_frac(share).radius(2.0).fill(color)));
    col().gap(6.0).child(words).child(bar)
}

pub fn logo(state: &State, name: &str, size: f32) -> El {
    let (tile, inner) = logos::tile(name, size);
    let radius = size * 0.24;
    let picture = state.logos.get(name).map(|image| picture(image, inner));
    let tile =
        el().size(size, size).center().radius(radius).fill(Color::srgb(tile)).border(1.0, Color::WHITE.alpha(0.1)).clip_rounded(radius);
    match picture {
        Some(picture) => tile.child(picture),
        None => tile,
    }
}

/// A logo without its tile.
pub fn mark(state: &State, name: &str, size: f32) -> Option<El> {
    state.logos.get(name).map(|image| picture(image, size))
}

/// An agent's logo without its tile, or its initial when it has none.
fn agent(state: &State, agent: &SessionAgent, size: f32) -> El {
    match agent.kind.as_deref().and_then(|kind| state.logos.get(kind)) {
        Some(_) if !DARK.get() && agent.kind.as_deref() == Some("codex") => logo(state, "codex", size),
        Some(image) => picture(image, size),
        None => initial(&agent.name, size),
    }
}

fn initial(name: &str, size: f32) -> El {
    let letter = name.chars().take(1).collect::<String>().to_uppercase();
    el().size(size, size).center().child(say(letter, TextStyle::new(size * 0.8, 600.0), muted_text()))
}

pub fn agent_mark(state: &State, app: App, size: f32) -> El {
    let (name, picture) = match app {
        App::T3(Some(by)) => (by.name.as_str(), agent(state, by, size)),
        App::T3(None) => ("T3 Code", logo(state, "t3code", size)),
        App::OpenCode(_) => ("OpenCode", logo(state, "opencode", size)),
    };
    picture.label(name).help(name)
}

/// The app a session runs in, with the logo of what it runs there on the corner.
pub fn app(state: &State, app: App) -> El {
    const SIZE: f32 = logos::APP_SIZE;
    const MARK: f32 = 10.0;
    let (name, mark, icon) = match app {
        App::T3(by) => {
            let corner = by.map(|by| (&by.name, logo(state, "t3code", MARK), card()));
            ("T3 Code", corner, agent_mark(state, app, SIZE))
        }
        App::OpenCode(by) => {
            let mark = by.map(|by| {
                let image = by.logo().and_then(|url| state.server().icons.get(&url)?.as_ref());
                match image {
                    Some(image) => (&by.name, picture(image, MARK), Color::srgb(0x292a30)),
                    None => (&by.name, initial(&by.name, MARK), card()),
                }
            });
            ("OpenCode", mark, logo(state, "opencode", SIZE))
        }
    };
    let label = mark.as_ref().map_or_else(|| name.to_owned(), |(by, ..)| format!("{name}, {by}"));
    let corner = mark.map(|(_, mark, backing)| {
        el().size(14.0, 14.0).center().radius(7.0).fill(backing).border(1.0, line()).absolute(SIZE - 10.0, SIZE - 10.0).child(mark)
    });
    el().size(SIZE, SIZE).help(&label).label(label).child(icon).children(corner)
}

fn picture(image: &Image, size: f32) -> El {
    el().size(size, size).pixels_fit(image.pixels(), SurfaceFit::Fit)
}

pub fn project_icon(state: &State, icon: &ProjectIcon, title: &str) -> El {
    const SIZE: f32 = 16.0;
    let letters = |words: &str, color: Color| {
        let style = TextStyle::new(8.0, 700.0).mono();
        el().size(SIZE, SIZE).center().radius(4.0).fill(color.alpha(0.14)).child(say(words, style, color))
    };
    match icon {
        ProjectIcon::Image { url } => match state.server().icons.get(url).and_then(Option::as_ref) {
            Some(image) => picture(image, SIZE).radius(4.0),
            None => letters(&title.chars().take(1).collect::<String>().to_uppercase(), muted_text()),
        },
        ProjectIcon::Monogram { text, color } => letters(text, tint(color)),
        ProjectIcon::Emoji { emoji } => el().size(SIZE, SIZE).center().child(say(emoji, TextStyle::new(12.0, 400.0), foreground())),
        ProjectIcon::None => letters("", muted_text()),
    }
}

fn tint(name: &str) -> Color {
    match name {
        "red" => adaptive(0x991b1b, 0xf87171),
        "orange" => adaptive(0x9a3412, 0xfb923c),
        "amber" => adaptive(0x92400e, 0xfbbf24),
        "yellow" => adaptive(0x854d0e, 0xfacc15),
        "lime" => adaptive(0x3f6212, 0xa3e635),
        "green" => adaptive(0x166534, 0x4ade80),
        "emerald" => adaptive(0x065f46, 0x34d399),
        "teal" => adaptive(0x115e59, 0x2dd4bf),
        "cyan" => adaptive(0x155e75, 0x22d3ee),
        "sky" => adaptive(0x075985, 0x38bdf8),
        "blue" => adaptive(0x1e40af, 0x60a5fa),
        "indigo" => adaptive(0x3730a3, 0xa5b4fc),
        "violet" => adaptive(0x5b21b6, 0xc4b5fd),
        "purple" => adaptive(0x6b21a8, 0xd8b4fe),
        "fuchsia" => adaptive(0x86198f, 0xe879f9),
        "pink" => adaptive(0x9d174d, 0xf472b6),
        "rose" => adaptive(0x9f1239, 0xfb7185),
        _ => adaptive(0x374151, 0x9ca3af),
    }
}

pub fn vm_state(state: VmState, existing: bool) -> (&'static str, Color, Color) {
    match state {
        VmState::Provisioning if !existing => ("Creating", primary(), primary()),
        VmState::Provisioning | VmState::Starting => ("Starting", primary(), primary()),
        VmState::Ready => ("Online", success(), success()),
        VmState::Busy => ("Working", primary(), primary()),
        VmState::Sleeping => ("Asleep", faint(), muted_text()),
        VmState::Error => ("Error", destructive(), destructive()),
        VmState::Gone | VmState::Unknown => ("Gone", faint(), muted_text()),
    }
}

pub fn session_state(state: SessionState) -> (&'static str, &'static Icon, Color) {
    match state {
        SessionState::Working => ("Working", &icons::WORKING, primary()),
        SessionState::Starting => ("Starting", &icons::WORKING, primary()),
        SessionState::Approval => ("Needs approval", &icons::APPROVAL, warning()),
        SessionState::Input => ("Needs input", &icons::INPUT, warning()),
        SessionState::Waiting => ("Waiting", &icons::WAITING, muted_text()),
        SessionState::Failed => ("Failed", &icons::FAILED, destructive()),
        SessionState::Done => ("Done", &icons::DONE, success()),
        SessionState::Idle => ("Idle", &icons::IDLE, muted_text()),
    }
}
