//! The web search of the assistant. Its keys stay here, as those of the providers do.

use dbx_core::web_search::WebSearchConfig;
use serde_json::{Map, Value};

use crate::session::Session;
use crate::settings::Nothing;

const PROVIDERS: [&str; 4] = ["tavily", "exa_mcp", "deepseek", "searxng"];

fn shown(config: &WebSearchConfig) -> Result<Value, String> {
    let mut value = serde_json::to_value(config).map_err(|error| error.to_string())?;
    for name in PROVIDERS {
        if let Some(provider) = value["providers"][name].as_object_mut()
            && let Some(key) = provider.remove("apiKey")
        {
            provider.insert("hasKey".into(), (key != "").into());
        }
    }
    Ok(value)
}

/// The settings with what the user changed. A key that is not among it stays.
fn changed(stored: &WebSearchConfig, change: Map<String, Value>) -> Result<WebSearchConfig, String> {
    let mut value = serde_json::to_value(stored).map_err(|error| error.to_string())?;
    for (name, new) in change {
        match new {
            Value::Object(providers) if name == "providers" => {
                for (name, fields) in providers {
                    if let (Some(provider), Value::Object(fields)) = (value["providers"][&name].as_object_mut(), fields)
                    {
                        provider.extend(fields.into_iter().filter(|(_, field)| !field.is_null()));
                    }
                }
            }
            new => value[name] = new,
        }
    }
    serde_json::from_value(value).map_err(|error| error.to_string())
}

impl Session {
    pub(crate) fn web_search(&self, _: Nothing) -> Result<Value, String> {
        self.run(|state| async move { shown(&state.storage.load_web_search_config().await?) })
    }

    pub(crate) fn save_web_search(&self, change: Map<String, Value>) -> Result<(), String> {
        self.run(|state| async move {
            let config = changed(&state.storage.load_web_search_config().await?, change)?;
            state.storage.save_web_search_config(&config).await
        })
    }
}

#[cfg(test)]
mod tests {
    use super::{WebSearchConfig, changed, shown};
    use serde_json::json;

    #[test]
    fn a_key_is_not_shown_and_stays_until_it_is_changed() {
        let mut stored = WebSearchConfig::default();
        stored.providers.deepseek.api_key = "secret-key".into();
        let seen = shown(&stored).unwrap();
        assert!(!seen.to_string().contains("secret-key"), "{seen}");
        assert_eq!(
            (&seen["providers"]["deepseek"]["hasKey"], &seen["providers"]["tavily"]["hasKey"]),
            (&json!(true), &json!(false))
        );

        let change =
            json!({"enabled": true, "providers": {"deepseek": {"endpoint": "https://other.test", "apiKey": null}}});
        let config = changed(&stored, change.as_object().cloned().unwrap()).unwrap();
        assert!(config.enabled);
        assert_eq!(
            (config.providers.deepseek.endpoint.as_str(), config.providers.deepseek.api_key.as_str()),
            ("https://other.test", "secret-key")
        );
        let config =
            changed(&stored, json!({"providers": {"deepseek": {"apiKey": ""}}}).as_object().cloned().unwrap()).unwrap();
        assert_eq!(config.providers.deepseek.api_key, "");
    }
}
