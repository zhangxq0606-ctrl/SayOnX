use crate::discovery;
use crate::drivers::rpc::RpcTransport;
use crate::protocol::ModelInfo;
use anyhow::{Result, anyhow};
use serde_json::json;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

pub struct CodexSession {
    rpc: Arc<RpcTransport>,
    default_model: tokio::sync::Mutex<Option<String>>,
    sandbox_dir: PathBuf,
}

impl CodexSession {
    pub async fn start(bin_path: &Path) -> Result<Self> {
        let sandbox_dir = discovery::create_sandbox_work_dir()?;
        let cmd = discovery::build_isolated_command(
            bin_path,
            &[
                "app-server",
                "--stdio",
                "--disable",
                "hooks",
                "-c",
                "mcp_servers={}",
                "-c",
                "project_doc_max_bytes=0",
            ],
            &sandbox_dir,
        );
        // Codex app-server omits `"jsonrpc":"2.0"` on the wire per official protocol docs.
        let rpc = match RpcTransport::spawn(cmd, false, "codex") {
            Ok(rpc) => rpc,
            Err(err) => {
                discovery::remove_sandbox_work_dir(&sandbox_dir);
                return Err(err);
            }
        };

        rpc.call(
            "initialize",
            json!({
                "clientInfo": {
                    "name": "sayonx-host",
                    "title": "SayOnX Host",
                    "version": env!("CARGO_PKG_VERSION")
                },
                "capabilities": {
                    "experimentalApi": false
                }
            }),
            Duration::from_secs(15),
        )
        .await?;

        rpc.notify("initialized", json!({})).await?;

        Ok(Self {
            rpc,
            default_model: tokio::sync::Mutex::new(None),
            sandbox_dir,
        })
    }

    /// Codex CLI silently falls back to `~/.codex/config.toml`'s model, which may be
    /// unavailable for the user's ChatGPT account. Resolve an explicit default locally.
    async fn resolve_model(&self, requested: Option<&str>) -> Option<String> {
        if let Some(m) = requested.filter(|s| !s.trim().is_empty()) {
            return Some(m.to_string());
        }
        let mut cached = self.default_model.lock().await;
        if let Some(m) = cached.as_ref() {
            return Some(m.clone());
        }
        let res = self
            .rpc
            .call(
                "model/list",
                json!({ "includeHidden": true, "limit": 100 }),
                Duration::from_secs(20),
            )
            .await
            .ok()?;
        let picked = pick_default_model(&res)?;
        *cached = Some(picked.clone());
        Some(picked)
    }

    pub async fn warm(&self, model: Option<&str>) {
        let _ = self.resolve_model(model).await;
    }

    pub async fn list_models(&self) -> Result<Vec<ModelInfo>> {
        let res = self
            .rpc
            .call(
                "model/list",
                json!({ "includeHidden": false, "limit": 50 }),
                Duration::from_secs(20),
            )
            .await?;

        let mut models = Vec::new();
        if let Some(arr) = res.get("data").and_then(|v| v.as_array()) {
            for item in arr {
                if item.get("hidden").and_then(|v| v.as_bool()) == Some(true) {
                    continue;
                }
                let Some(id) = item.get("id").and_then(|v| v.as_str()) else {
                    continue;
                };
                let label = item
                    .get("displayName")
                    .or_else(|| item.get("name"))
                    .and_then(|v| v.as_str())
                    .unwrap_or(id)
                    .to_string();
                models.push(ModelInfo {
                    id: id.to_string(),
                    label,
                });
            }
        }
        Ok(models)
    }

    pub async fn ask(
        &self,
        system: &str,
        user: &str,
        model: Option<&str>,
        cancel: Arc<AtomicBool>,
        mut on_delta: impl FnMut(&str),
    ) -> Result<String> {
        self.rpc.drain_events().await;

        let effective_model = self.resolve_model(model).await;
        let cwd = self.sandbox_dir.to_string_lossy().to_string();
        let mut thread_params = json!({
            "cwd": cwd,
            "sandbox": "read-only",
            "approvalPolicy": "never",
            "ephemeral": true,
            "baseInstructions": system
        });
        if let Some(m) = effective_model.as_deref() {
            thread_params["model"] = json!(m);
        }

        let thread_res = self
            .rpc
            .call("thread/start", thread_params, Duration::from_secs(20))
            .await?;
        let thread_id = thread_res["thread"]["id"]
            .as_str()
            .ok_or_else(|| anyhow!("Codex 未返回有效的 threadId"))?
            .to_string();

        let mut turn_params = json!({
            "threadId": thread_id,
            "input": [{ "type": "text", "text": user }],
            "cwd": cwd,
            "approvalPolicy": "never",
            "sandboxPolicy": { "type": "readOnly" },
            "effort": "low"
        });
        if let Some(m) = effective_model.as_deref() {
            turn_params["model"] = json!(m);
        }

        let turn_res = self
            .rpc
            .call("turn/start", turn_params, Duration::from_secs(20))
            .await?;
        let turn_id = turn_res["turn"]["id"]
            .as_str()
            .ok_or_else(|| anyhow!("Codex 未返回有效的 turnId"))?
            .to_string();

        let mut accumulated = String::new();
        let mut fallback_text = String::new();
        let mut last_activity = Instant::now();
        let idle_limit = Duration::from_secs(90);

        loop {
            if cancel.load(Ordering::Relaxed) {
                let _ = self
                    .rpc
                    .notify(
                        "turn/interrupt",
                        json!({ "threadId": thread_id, "turnId": turn_id }),
                    )
                    .await;
                return Err(anyhow!("已取消转换"));
            }
            if last_activity.elapsed() > idle_limit {
                return Err(anyhow!("Codex 响应超时（90 秒无输出）"));
            }

            let Some(ev) = self.rpc.next_event(Duration::from_millis(80)).await else {
                continue;
            };

            // Reject any server-initiated tool/approval reverse requests immediately.
            if let (Some(req_id), Some(method)) = (ev.get("id"), ev.get("method").and_then(|m| m.as_str()))
            {
                let _ = self
                    .rpc
                    .reply_error(req_id, -32601, &format!("tool approval disabled ({method})"))
                    .await;
                continue;
            }

            let method = ev.get("method").and_then(|m| m.as_str()).unwrap_or("");
            let params = &ev["params"];

            match method {
                "item/agentMessage/delta" => {
                    if params.get("turnId").and_then(|v| v.as_str()) == Some(turn_id.as_str()) {
                        if let Some(delta) = params.get("delta").and_then(|v| v.as_str()) {
                            if !delta.is_empty() {
                                last_activity = Instant::now();
                                accumulated.push_str(delta);
                                on_delta(delta);
                            }
                        }
                    }
                }
                "item/reasoning/summaryTextDelta" | "item/reasoning/textDelta" => {
                    last_activity = Instant::now();
                }
                "item/completed" => {
                    if params.get("turnId").and_then(|v| v.as_str()) == Some(turn_id.as_str()) {
                        let item = &params["item"];
                        if item.get("type").and_then(|v| v.as_str()) == Some("agentMessage") {
                            if let Some(txt) = item.get("text").and_then(|v| v.as_str()) {
                                fallback_text = txt.to_string();
                            }
                        }
                    }
                }
                "turn/completed" => {
                    if params["turn"]["id"].as_str() == Some(turn_id.as_str()) {
                        let status = params["turn"]["status"].as_str().unwrap_or("completed");
                        if status == "interrupted" {
                            return Err(anyhow!("已取消转换"));
                        }
                        if status == "failed" {
                            let err_msg = params["turn"]["error"]["message"]
                                .as_str()
                                .unwrap_or("Codex 执行失败");
                            return Err(anyhow!(friendly_codex_error(err_msg)));
                        }
                        let final_text = if !accumulated.is_empty() {
                            accumulated
                        } else {
                            fallback_text
                        };
                        if final_text.trim().is_empty() {
                            return Err(anyhow!("Codex 未返回有效文本，请重试"));
                        }
                        return Ok(final_text);
                    }
                }
                "error" => {
                    let event_turn_id = params
                        .get("turnId")
                        .and_then(|v| v.as_str())
                        .or_else(|| params.pointer("/turn/id").and_then(|v| v.as_str()));
                    if let Some(tid) = event_turn_id {
                        if tid != turn_id {
                            continue;
                        }
                    }
                    let msg = params["error"]["message"]
                        .as_str()
                        .or_else(|| params["message"].as_str())
                        .unwrap_or("Codex 内部错误");
                    return Err(anyhow!(friendly_codex_error(msg)));
                }
                _ => {}
            }
        }
    }

    pub async fn shutdown(&self) {
        self.rpc.shutdown().await;
        discovery::remove_sandbox_work_dir(&self.sandbox_dir);
    }
}

/// Picks the account-usable default model: the CLI's own default if visible,
/// otherwise the first non-hidden entry from `model/list`.
fn pick_default_model(res: &serde_json::Value) -> Option<String> {
    let data = res.get("data")?.as_array()?;
    let visible = || {
        data.iter()
            .filter(|m| m.get("hidden").and_then(|v| v.as_bool()) != Some(true))
    };
    if let Some(found) =
        visible().find(|m| m.get("isDefault").and_then(|v| v.as_bool()) == Some(true))
    {
        if let Some(id) = found.get("id").and_then(|v| v.as_str()) {
            return Some(id.to_string());
        }
    }
    visible()
        .find_map(|m| m.get("id").and_then(|v| v.as_str()).map(|s| s.to_string()))
}

fn friendly_codex_error(raw: &str) -> String {
    let lower = raw.to_lowercase();
    if lower.contains("model is not supported") || lower.contains("model_not_found") {
        return "Codex 当前模型不被该账号支持：请在扩展里点「读取列表」选一个可用模型后重试"
            .to_string();
    }
    if lower.contains("not logged in") || lower.contains("unauthorized") || lower.contains("auth") {
        return "Codex 未登录：请在终端运行 codex login 后重试".to_string();
    }
    if lower.contains("rate limit") || lower.contains("usage limit") || lower.contains("429") {
        return format!("Codex 订阅额度暂时受限：{raw}");
    }
    format!("Codex 调用失败：{raw}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picks_visible_default_model_and_skips_hidden_entries() {
        let sample = json!({
            "data": [
                { "id": "gpt-reserve", "hidden": true, "isDefault": false },
                { "id": "gpt-6-luna", "hidden": false, "isDefault": true },
                { "id": "gpt-5.6-luna", "hidden": false, "isDefault": false }
            ]
        });
        assert_eq!(pick_default_model(&sample).as_deref(), Some("gpt-6-luna"));
    }

    #[test]
    fn falls_back_to_first_visible_model_when_no_default_flag() {
        let sample = json!({
            "data": [
                { "id": "hidden-one", "hidden": true },
                { "id": "visible-one", "hidden": false }
            ]
        });
        assert_eq!(pick_default_model(&sample).as_deref(), Some("visible-one"));
        assert!(pick_default_model(&json!({ "data": [] })).is_none());
    }
}
