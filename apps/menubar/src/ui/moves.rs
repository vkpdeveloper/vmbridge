use rune::tok::TextStyle;
use rune::{Anim, AnimExt, Color, Curve, Easing, El, Transition};

use super::kit::say;

pub fn ease() -> Curve {
    Curve::tween(0.19, Easing::EASE_OUT)
}

pub fn reveal(view: El) -> El {
    let mut transition = Transition::opacity();
    transition.insertion.opacity = 0.64;
    view.transition(transition).transition_motion(Curve::tween(0.13, Easing::EASE_OUT), Anim::INSTANT)
}

pub fn fade(view: El) -> El {
    view.transition(Transition::opacity()).transition_motion(Curve::tween(0.14, Easing::EASE_OUT), Curve::tween(0.08, Easing::EASE_OUT))
}

pub fn ends(words: El) -> El {
    words.frame_motion(Anim::INSTANT)
}

pub fn joins(part: El) -> El {
    part.transition(Transition::opacity().hold_layout()).transition_motion(ease(), Curve::tween(0.12, Easing::EASE_OUT))
}

pub fn disclosure(content: El) -> El {
    joins(content).transition_opacity_motion(Curve::tween(0.13, Easing::EASE_OUT).delay(0.035), Curve::tween(0.08, Easing::EASE_OUT))
}

pub fn reading(key: &str, words: &str, style: TextStyle, color: Color) -> El {
    ends(say(words, style, color).key(key))
}

pub fn fill(bar: El) -> El {
    bar.frame_motion(ease())
}
