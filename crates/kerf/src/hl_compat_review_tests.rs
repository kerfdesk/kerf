// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The look of every second at what a bot has lost today, against a person's Resume.

use super::*;

/// The look asks the bot's world, a person presses Resume, and the look writes what it was told before that: the
/// stop is back in the file. Resume answered "ok", and the bot is refused with `limit day_loss` until a second one.
/// The steps are those of `keep_days`, with Resume between its question and its write.
#[tokio::test]
async fn a_resume_is_not_undone_by_a_look_that_began_before_it() {
    let dir = std::env::temp_dir().join(format!("kerf-review-{}", hl_core::random_hex(6)));
    std::fs::create_dir_all(&dir).unwrap();
    let mut cfg = crate::config::Config {
        path: dir.join(crate::config::DEFAULT_CONFIG_FILE),
        ..Default::default()
    };
    cfg.extensions.enabled = true;
    let state = crate::api::offline_state_in(cfg, "127.0.0.1:1".parse().unwrap());
    let limits = crate::bot_wall::Limits {
        max_orders_min: 0,
        max_day_loss_usd: 25.0,
        ..Default::default()
    };
    let (bot, _token) = state
        .bots
        .create_with("mm", BotMode::Paper, Vec::new(), 0.0, limits, 1)
        .unwrap();
    let today = hl_core::now_ms() / 86_400_000;
    assert!(state.bots.keep_day(&bot, today, 30.0, true).unwrap());
    let grant = |state: &Shared| state.bots.list()[0].clone();
    let asked = grant(&state);
    let (lost, stopped) = day_in_world(&state, &asked, false)
        .await
        .expect("the desk knows the day");
    assert!(stopped, "the bot's world says that it is stopped");
    let resumed = resume(State(state.clone()), Path(bot.id)).await;
    assert!(resumed.status().is_success());
    assert!(!grant(&state).kept.day_loss, "Resume is in the file");
    state.bots.keep_day(&asked, today, lost, stopped).unwrap();
    let kept = grant(&state).kept;
    let _ = std::fs::remove_dir_all(&dir);
    assert!(
        !kept.day_loss,
        "the look undid the person's Resume: {kept:?}"
    );
}
