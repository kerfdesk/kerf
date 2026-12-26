// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A bot's name can be changed (v1.3.1).
//!
//! Connect a bot makes a bot at one press and names it `bot-1` itself, so the person names it afterwards, on its card.
//! The name is a label for the person: the bot's number, its token, its markets, its limits and what it holds stay
//! as they are, and nothing is sent anywhere.
//!
//! * The rule of a name is the rule of a new bot's, and it is written once ([`crate::bots::clean_name`]): its spaces
//!   at the ends are cut, it is one line of 40 characters at most, and it is not empty.
//! * A person's route (`ui_router`): a bot cannot rename itself with its token.
//! * The sample bot keeps its name: it is KERF's, and the page says so beside it.

use super::*;

#[derive(serde::Deserialize)]
pub(super) struct NewName {
    name: String,
}

/// `POST /api/bots/:id/name` with `{ "name": "..." }`: the bot as it is now.
pub(super) async fn rename(
    State(state): State<Shared>,
    Path(id): Path<u32>,
    Json(new): Json<NewName>,
) -> Response {
    let name = match crate::bots::clean_name(&new.name) {
        Ok(name) => name,
        Err(text) => return refuse(StatusCode::BAD_REQUEST, "name", &text),
    };
    if let Some(no) = bot_sample::keeps(&state, id, true, "name") {
        return no;
    }
    let Some(was) = state.bots.list().into_iter().find(|g| g.id == id) else {
        return refuse(
            StatusCode::NOT_FOUND,
            "no_such_bot",
            "no bot with that number",
        );
    };
    if was.name == name {
        return Json(json!({ "bot": view(&was) })).into_response();
    }
    match state.bots.update(id, |g| g.name = name) {
        Ok(Some(grant)) => {
            let text = format!("renamed: {} is {} now", was.name, grant.name);
            journal(id, "event", "name", text);
            Json(json!({ "bot": view(&grant) })).into_response()
        }
        Ok(None) => refuse(
            StatusCode::NOT_FOUND,
            "no_such_bot",
            "no bot with that number",
        ),
        Err(e) => refuse(StatusCode::INTERNAL_SERVER_ERROR, "bot_failed", &e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn desk() -> (Shared, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!("kerf-name-{}", hl_core::random_hex(6)));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = crate::config::Config {
            path: dir.join(crate::config::DEFAULT_CONFIG_FILE),
            ..Default::default()
        };
        let state = crate::api::offline_state_in(cfg, "127.0.0.1:1".parse().unwrap());
        (state, dir)
    }

    async fn body_of(answer: Response) -> Value {
        let bytes = axum::body::to_bytes(answer.into_body(), 1 << 20)
            .await
            .unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    async fn named(state: &Shared, id: u32, name: &str) -> (StatusCode, Value) {
        let new: NewName = serde_json::from_value(json!({ "name": name })).unwrap();
        let answer = rename(State(state.clone()), Path(id), Json(new)).await;
        let status = answer.status();
        (status, body_of(answer).await)
    }

    /// The name changes and nothing else does: the number, the token, the markets, the limits; the bots' file has the
    /// new name, and the journal says what the bot was called.
    #[tokio::test]
    async fn a_name_changes_and_nothing_else_does() {
        let (state, dir) = desk().await;
        let coins = vec!["SOAK1".to_string()];
        let (was, token) = state
            .bots
            .create("bot-1", BotMode::Paper, coins, 75.0, 1)
            .unwrap();
        let (status, said) = named(&state, was.id, "  eth maker  ").await;
        assert_eq!(status, StatusCode::OK, "{said}");
        assert_eq!(said["bot"]["name"], "eth maker");
        assert!(!said.to_string().contains(&token), "no token in the answer");
        let now = state
            .bots
            .find(&token)
            .expect("the token still opens the door");
        assert_eq!(now.name, "eth maker");
        let same = BotGrant {
            name: was.name.clone(),
            ..now.clone()
        };
        assert_eq!(same, was, "nothing else changed");
        // and the bots' file has it: a desk started again reads the new name
        let kept: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|f| std::fs::read_to_string(f.ok()?.path()).ok())
            .collect();
        assert!(kept.iter().any(|f| f.contains("\"eth maker\"")), "{kept:?}");
        assert!(!kept.iter().any(|f| f.contains("\"bot-1\"")), "{kept:?}");
        // the journal says what it was called; the same name again is no change and no new line
        // (the journals of this process are kept by a bot's number, so the line is counted by its words)
        let lines = || {
            let all = serde_json::to_string(&refusals_of(was.id)).unwrap();
            all.matches("renamed: bot-1 is eth maker now").count()
        };
        assert_eq!(lines(), 1);
        let (status, _) = named(&state, was.id, "eth maker").await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(lines(), 1);
    }

    /// No empty name, no name of several lines, a long one is cut as a new bot's is; no bot with that number.
    #[tokio::test]
    async fn the_rule_of_a_name_is_the_rule_of_a_new_bots() {
        let (state, _dir) = desk().await;
        let (bot, _) = state
            .bots
            .create("bot-1", BotMode::Paper, vec!["SOAK1".into()], 0.0, 1)
            .unwrap();
        let bad = [
            "",
            "   ",
            "two\nlines",
            "tab\there",
            "esc\u{1b}[2J",
            "line\u{2028}separator",
            "paragraph\u{2029}separator",
            "turned\u{202e}round",
            "mark\u{200f}",
            "isolate\u{2067}d",
        ];
        for bad in bad {
            let (status, said) = named(&state, bot.id, bad).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{bad:?}: {said}");
            assert_eq!(said["code"], "name");
            // and a new bot is refused the same name, in the same words
            let coins = vec!["SOAK2".to_string()];
            let new = state.bots.create(bad, BotMode::Paper, coins, 0.0, 1);
            assert_eq!(new.err().as_deref(), said["msg"].as_str(), "{bad:?}");
        }
        assert_eq!(state.bots.list().len(), 1);
        assert_eq!(state.bots.list()[0].name, "bot-1");
        let long = "n".repeat(90);
        let (status, said) = named(&state, bot.id, &long).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(said["bot"]["name"], "n".repeat(crate::bots::NAME_LONGEST));
        // a name cut in the middle of its words does not end with a space, renamed or new
        let cut = format!("{} and the rest of it", "w".repeat(39));
        let (status, said) = named(&state, bot.id, &cut).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(said["bot"]["name"], "w".repeat(39));
        let coins = vec!["SOAK2".to_string()];
        let cut = format!("{} and more", "v".repeat(39));
        let (new, _) = state
            .bots
            .create(&cut, BotMode::Paper, coins, 0.0, 1)
            .unwrap();
        assert_eq!(new.name, "v".repeat(39));
        let (status, said) = named(&state, bot.id + 7, "x").await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{said}");
    }
}
