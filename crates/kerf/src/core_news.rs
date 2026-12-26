// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! News-to-Trade: headlines a program of the user's own sends to the desk (the signed webhook
//! `POST /api/hook/v1/news`, or a test from the desk's page), only when the desk was started with
//! `--allow-reference-feeds`. The desk keeps the last 100, shows them on the News tab with the
//! rules whose `news` trigger they match, and the rules read them. The desk never fetches news
//! itself, and a headline never trades by itself: only a rule the user armed does, within its
//! limits.

use super::*;

pub(super) const NEWS_KEPT: usize = 100;
const HEADLINE_MAX: usize = 300;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub(super) struct NewsItem {
    pub id: String,
    pub t_ms: u64,
    pub source: String,
    pub headline: String,
    pub url: Option<String>,
    pub coins: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct NewsParams {
    pub headline: String,
    #[serde(default)]
    pub source: Option<String>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub coins: Vec<String>,
    #[serde(default)]
    pub id: Option<String>,
}

#[derive(Default)]
pub(super) struct NewsDesk {
    items: VecDeque<NewsItem>,
    next: u64,
}

impl Core {
    pub(super) fn news_items(&self) -> impl Iterator<Item = &NewsItem> {
        self.news.items.iter()
    }

    /// A headline in; `test`: from the desk's own page.
    pub(super) fn news_add(&mut self, params: NewsParams, test: bool) -> Result<Value, String> {
        self.news_insert(params, test, hl_core::endpoints::reference_feeds_allowed())
    }

    fn news_insert(
        &mut self,
        params: NewsParams,
        test: bool,
        allowed: bool,
    ) -> Result<Value, String> {
        if !allowed {
            return Err("News-to-Trade needs the desk started with --allow-reference-feeds".into());
        }
        let headline: String = params
            .headline
            .chars()
            .filter(|c| !c.is_control())
            .collect::<String>()
            .trim()
            .to_string();
        if headline.is_empty() || headline.chars().count() > HEADLINE_MAX {
            return Err(format!("a headline is 1 to {HEADLINE_MAX} characters"));
        }
        let source: String = params
            .source
            .unwrap_or_else(|| {
                if test {
                    "test".into()
                } else {
                    "webhook".into()
                }
            })
            .chars()
            .filter(|c| !c.is_control())
            .take(40)
            .collect();
        let url = match params
            .url
            .map(|u| u.trim().to_string())
            .filter(|u| !u.is_empty())
        {
            Some(u)
                if (u.starts_with("https://") || u.starts_with("http://")) && u.len() <= 500 =>
            {
                Some(u)
            }
            Some(_) => return Err("url is an http(s) address of at most 500 characters".into()),
            None => None,
        };
        if params.coins.len() > 8 {
            return Err("at most 8 markets per headline".into());
        }
        let mut coins = Vec::new();
        for coin in params.coins {
            let coin = coin.trim().to_string();
            if self.universe.get(&coin).is_none() {
                return Err(format!("there is no market {coin}"));
            }
            if !coins.contains(&coin) {
                coins.push(coin);
            }
        }
        let id = match params
            .id
            .map(|i| i.trim().chars().take(64).collect::<String>())
        {
            Some(id) if !id.is_empty() => {
                if self.news.items.iter().any(|n| n.id == id) {
                    return Ok(json!({ "id": id, "duplicate": true }));
                }
                id
            }
            _ => {
                self.news.next += 1;
                format!("n{}", self.news.next)
            }
        };
        let item = NewsItem {
            id: id.clone(),
            t_ms: now_ms(),
            source,
            headline,
            url,
            coins,
        };
        if self.news.items.len() >= NEWS_KEPT {
            self.news.items.pop_back();
        }
        self.news.items.push_front(item);
        self.state_dirty = true;
        Ok(json!({ "id": id, "duplicate": false }))
    }

    /// The News tab: the items newest first, each with the rules it matches.
    pub(super) fn news_view(&self) -> Value {
        let allowed = hl_core::endpoints::reference_feeds_allowed();
        let rules: Vec<(&hl_engines::rules::Rule, &Vec<String>)> = self
            .rule_book
            .book
            .rules()
            .iter()
            .flat_map(|r| {
                r.triggers.iter().filter_map(move |t| match t {
                    hl_engines::rules::Trigger::News { keywords, .. } => Some((r, keywords)),
                    _ => None,
                })
            })
            .collect();
        let items: Vec<Value> = self
            .news
            .items
            .iter()
            .map(|n| {
                let matched: Vec<Value> = rules
                    .iter()
                    .filter(|(r, keywords)| {
                        hl_engines::rules::news_matches(keywords, &r.coin, &n.headline, &n.coins)
                    })
                    .map(|(r, _)| json!({ "rule_id": r.id, "name": r.name }))
                    .collect();
                let mut value = json!(n);
                value["matched"] = json!(matched);
                value
            })
            .collect();
        json!({
            "allowed": allowed,
            "webhook": {
                "path": crate::ext_api::hook::NEWS_PATH,
                "enabled": self.cfg.extensions.enabled && self.cfg.extensions.webhook,
            },
            "items": items,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn params(headline: &str, coins: &[&str]) -> NewsParams {
        NewsParams {
            headline: headline.into(),
            source: None,
            url: None,
            coins: coins.iter().map(|c| c.to_string()).collect(),
            id: None,
        }
    }

    #[test]
    fn headlines_need_the_flag_and_are_checked() {
        let (mut core, _rx, _ui) = offline_core(3);
        let coin = core.universe.markets[0].coin.clone();
        // the tests run without --allow-reference-feeds: the desk's own path refuses
        let refused = core
            .news_add(params("ETF approved", &[]), true)
            .unwrap_err();
        assert!(refused.contains("--allow-reference-feeds"));
        assert_eq!(core.news_view()["allowed"], false);
        let core_add = |core: &mut Core, p: NewsParams, test: bool| core.news_insert(p, test, true);
        let first = core_add(&mut core, params("  ETF approved  ", &[&coin]), true).unwrap();
        assert_eq!(first["duplicate"], false);
        let view = core.news_view();
        assert_eq!(view["items"][0]["headline"], "ETF approved");
        assert_eq!(view["items"][0]["source"], "test");
        assert_eq!(view["items"][0]["coins"], json!([coin]));
        // an id seen before is not added twice
        let mut with_id = params("hack at a bridge", &[]);
        with_id.id = Some("feed-1".into());
        core_add(&mut core, with_id.clone(), false).unwrap();
        assert_eq!(
            core_add(&mut core, with_id, false).unwrap()["duplicate"],
            true
        );
        assert_eq!(core.news_view()["items"].as_array().unwrap().len(), 2);
        assert_eq!(core.news_view()["items"][0]["source"], "webhook");
        // refused: empty, unknown market, a non-http url
        assert!(core_add(&mut core, params(" ", &[]), true).is_err());
        assert!(core_add(&mut core, params("x", &["NOPE"]), true)
            .unwrap_err()
            .contains("NOPE"));
        let mut bad_url = params("x", &[]);
        bad_url.url = Some("file:///etc/passwd".into());
        assert!(core_add(&mut core, bad_url, true).is_err());
        // the ring keeps the newest
        for i in 0..(NEWS_KEPT + 5) {
            core_add(&mut core, params(&format!("item {i}"), &[]), true).unwrap();
        }
        let items = core.news_view()["items"].as_array().unwrap().clone();
        assert_eq!(items.len(), NEWS_KEPT);
        assert_eq!(items[0]["headline"], format!("item {}", NEWS_KEPT + 4));
    }
}
