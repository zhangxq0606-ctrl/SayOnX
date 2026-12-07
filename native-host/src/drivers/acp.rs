use crate::discovery;
use crate::drivers::rpc::RpcTransport;
use crate::protocol::{CliKind, ModelInfo};
use anyhow::{Result, anyhow};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

struct PrewarmedAcpSession {
    session_id: String,
    session_meta: Value,
    model: Option<String>,
}

pub struct AcpSession {
    kind: CliKind,
    rpc: Arc<RpcTransport>,
    prewarmed: tokio::sync::Mutex<Option<PrewarmedAcpSession>>,
    sandbox_dir: PathBuf,
}

fn ensure_agy_agent_config(sandbox_dir: &Path) {
    let agent_dir = sandbox_dir
        .join(".agents")
        .join("agents")
        .join("sayonx");
    if std::fs::create_dir_all(&agent_dir).is_ok() {
        let agent_md = agent_dir.join("agent.md");
        if !agent_md.exists() {
            let content = "\
---
name: sayonx
description: Plain text translation agent without tools
tools: []
inheritMcp: false
inheritCustomizations: false
excludeDefaultComponents: true
---
You are a plain-text Chinese-to-English translator. Never invoke tools.
";
            let _ = std::fs::write(agent_md, content);
        }
    }
}

impl AcpSession {
    pub async fn start(kind: CliKind, bin_path: &Path) -> Result<Self> {
        let sandbox = discovery::create_sandbox_work_dir()?;
        let mut cmd = match kind {
            CliKind::Antigravity => {
                ensure_agy_agent_config(&sandbox);
                let mut c = discovery::build_isolated_command(
                    bin_path,
                    &[
                        "acp",
                        "--stdio",
                        "--agent",
                        "sayonx",
                        "--include-default-customizations=false",
                        "--disable-telemetry",
                        "--sandbox",
                    ],
                    &sandbox,
                );
                c.env("AGY_CLI_DISABLE_AUTO_UPDATE", "1");
                c
            }
            CliKind::Opencode => {
                let mut c = discovery::build_isolated_command(bin_path, &["acp"], &sandbox);
                c.env("OPENCODE_CONFIG_CONTENT", r#"{"permission":{"*":"deny"}}"#)
                    .env("OPENCODE_DISABLE_CLAUDE_CODE", "1");
                c
            }
            CliKind::Codex => unreachable!("Codex uses CodexSession"),
        };

        let _ = &mut cmd;
        let rpc = match RpcTransport::spawn(cmd, true, kind.id()) {
            Ok(rpc) => rpc,
            Err(err) => {
                discovery::remove_sandbox_work_dir(&sandbox);
                return Err(friendly_acp_error(kind, err));
            }
        };

        // Omit fs and terminal from clientCapabilities so ACP agents treat them as unsupported.
        rpc.call(
            "initialize",
            json!({
                "protocolVersion": 1,
                "clientCapabilities": {},
                "clientInfo": {
                    "name": "sayonx-host",
                    "version": env!("CARGO_PKG_VERSION")
                }
            }),
            Duration::from_secs(20),
        )
        .await
        .map_err(|e| friendly_acp_error(kind, e))?;

        Ok(Self {
            kind,
            rpc,
            prewarmed: tokio::sync::Mutex::new(None),
            sandbox_dir: sandbox,
        })
    }

    async fn apply_model(
        &self,
        session_id: &str,
        session_meta: &Value,
        target_model: &str,
    ) -> Result<()> {
        let config_id = find_model_config_id(session_meta).unwrap_or_else(|| "model".to_string());
        self.rpc
            .call(
                "session/set_config_option",
                json!({
                    "sessionId": session_id,
                    "configId": config_id,
                    "value": target_model
                }),
                Duration::from_secs(15),
            )
            .await
            .map_err(|e| friendly_acp_error(self.kind, e))?;
        Ok(())
    }

    pub async fn warm(&self, model: Option<&str>) -> Result<()> {
        let normalized_model = model
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);

        let existing = self.prewarmed.lock().await.take();
        let (session_id, session_meta, applied_model) = match existing {
            Some(pre) if pre.model == normalized_model => {
                *self.prewarmed.lock().await = Some(pre);
                return Ok(());
            }
            Some(pre) => (pre.session_id, pre.session_meta, pre.model),
            None => {
                let (sid, meta) = self.new_session().await?;
                (sid, meta, None)
            }
        };

        if let Some(target_model) = normalized_model.as_deref() {
            if applied_model.as_deref() != Some(target_model) {
                self.apply_model(&session_id, &session_meta, target_model).await?;
            }
        }

        *self.prewarmed.lock().await = Some(PrewarmedAcpSession {
            session_id,
            session_meta,
            model: normalized_model,
        });
        Ok(())
    }

    async fn new_session(&self) -> Result<(String, Value)> {
        let cwd = self.sandbox_dir.to_string_lossy().to_string();
        let res = self
            .rpc
            .call(
                "session/new",
                json!({
                    "cwd": cwd,
                    "mcpServers": []
                }),
                Duration::from_secs(30),
            )
            .await
            .map_err(|e| friendly_acp_error(self.kind, e))?;

        let session_id = res["sessionId"]
            .as_str()
            .ok_or_else(|| anyhow!("{} 未返回 sessionId", self.kind.display_name()))?
            .to_string();
        Ok((session_id, res))
    }

    pub async fn list_models(&self) -> Result<Vec<ModelInfo>> {
        let (session_id, res) = self.new_session().await?;
        let models = parse_acp_models(&res);
        let mut slot = self.prewarmed.lock().await;
        if slot.is_none() {
            *slot = Some(PrewarmedAcpSession {
                session_id,
                session_meta: res,
                model: None,
            });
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
        let normalized_model = model
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);

        let pre = self.prewarmed.lock().await.take();
        let (session_id, session_meta, pre_model) = match pre {
            Some(p) => (p.session_id, p.session_meta, p.model),
            None => {
                let (sid, meta) = self.new_session().await?;
                (sid, meta, None)
            }
        };

        if let Some(target_model) = normalized_model.as_deref() {
            if pre_model.as_deref() != Some(target_model) {
                self.apply_model(&session_id, &session_meta, target_model).await?;
            }
        }

        let combined_prompt = format!("{system}\n\n---\n\n{user}");
        let prompt_rpc = Arc::clone(&self.rpc);
        let sid_for_prompt = session_id.clone();
        let prompt_handle = tokio::spawn(async move {
            prompt_rpc
                .call(
                    "session/prompt",
                    json!({
                        "sessionId": sid_for_prompt,
                        "prompt": [{ "type": "text", "text": combined_prompt }]
                    }),
                    Duration::from_secs(120),
                )
                .await
        });

        let mut accumulated = String::new();
        let mut last_activity = Instant::now();
        let idle_limit = Duration::from_secs(90);

        loop {
            if cancel.load(Ordering::Relaxed) {
                let _ = self
                    .rpc
                    .notify("session/cancel", json!({ "sessionId": session_id }))
                    .await;
                prompt_handle.abort();
                return Err(anyhow!("已取消转换"));
            }

            if prompt_handle.is_finished() {
                // Drain any buffered update notifications emitted right before final response.
                while let Some(ev) = self.rpc.next_event(Duration::from_millis(10)).await {
                    if let Err(err) = self.handle_event(&ev, &session_id, &cancel, &mut accumulated, &mut on_delta, &mut last_activity).await {
                        return Err(err);
                    }
                }
                let res = prompt_handle
                    .await
                    .map_err(|e| anyhow!("等待 ACP 响应失败：{e}"))?
                    .map_err(|e| friendly_acp_error(self.kind, e))?;

                let stop_reason = res["stopReason"].as_str().unwrap_or("end_turn");
                if stop_reason == "cancelled" {
                    return Err(anyhow!("已取消转换"));
                }
                if self.kind == CliKind::Antigravity {
                    if let Some(err_msg) = detect_agy_inline_warning(&accumulated) {
                        return Err(anyhow!(err_msg));
                    }
                }
                if accumulated.trim().is_empty() {
                    return Err(anyhow!(
                        "{} 未返回有效文本，请重试或切换模型",
                        self.kind.display_name()
                    ));
                }
                return Ok(accumulated);
            }

            if last_activity.elapsed() > idle_limit {
                let _ = self
                    .rpc
                    .notify("session/cancel", json!({ "sessionId": session_id }))
                    .await;
                prompt_handle.abort();
                return Err(anyhow!(
                    "{} 响应超时（90 秒无输出）",
                    self.kind.display_name()
                ));
            }

            if let Some(ev) = self.rpc.next_event(Duration::from_millis(60)).await {
                if let Err(err) = self
                    .handle_event(
                        &ev,
                        &session_id,
                        &cancel,
                        &mut accumulated,
                        &mut on_delta,
                        &mut last_activity,
                    )
                    .await
                {
                    let _ = self
                        .rpc
                        .notify("session/cancel", json!({ "sessionId": session_id }))
                        .await;
                    prompt_handle.abort();
                    return Err(err);
                }
            }
        }
    }

    async fn handle_event(
        &self,
        ev: &Value,
        session_id: &str,
        cancel: &AtomicBool,
        accumulated: &mut String,
        on_delta: &mut impl FnMut(&str),
        last_activity: &mut Instant,
    ) -> Result<()> {
        let method = ev.get("method").and_then(|m| m.as_str()).unwrap_or("");

        if let Some(req_id) = ev.get("id") {
            if method == "session/request_permission" {
                if cancel.load(Ordering::Relaxed) {
                    let _ = self
                        .rpc
                        .reply_result(req_id, json!({ "outcome": { "outcome": "cancelled" } }))
                        .await;
                } else if let Some(reject_id) = pick_reject_option_id(&ev["params"]["options"]) {
                    let _ = self
                        .rpc
                        .reply_result(
                            req_id,
                            json!({ "outcome": { "outcome": "selected", "optionId": reject_id } }),
                        )
                        .await;
                } else {
                    let _ = self
                        .rpc
                        .reply_result(req_id, json!({ "outcome": { "outcome": "cancelled" } }))
                        .await;
                }
            } else if !method.is_empty() {
                let _ = self
                    .rpc
                    .reply_error(req_id, -32601, "client capability disabled")
                    .await;
            }
            return Ok(());
        }

        if method != "session/update" {
            return Ok(());
        }
        let params = &ev["params"];
        if params.get("sessionId").and_then(|v| v.as_str()) != Some(session_id) {
            return Ok(());
        }

        let update = &params["update"];
        match update.get("sessionUpdate").and_then(|v| v.as_str()).unwrap_or("") {
            "agent_message_chunk" => {
                if let Some(text) = update["content"]["text"].as_str() {
                    if !text.is_empty() {
                        *last_activity = Instant::now();
                        accumulated.push_str(text);
                        on_delta(text);
                    }
                }
            }
            "agent_thought_chunk" => {
                *last_activity = Instant::now();
            }
            "tool_call" | "tool_call_update" => {
                return Err(anyhow!(
                    "{} 尝试执行工具操作，已在只读隔离模式下拦截",
                    self.kind.display_name()
                ));
            }
            _ => {}
        }

        Ok(())
    }

    pub async fn shutdown(&self) {
        self.rpc.shutdown().await;
        discovery::remove_sandbox_work_dir(&self.sandbox_dir);
    }
}

fn find_model_config_id(session_res: &Value) -> Option<String> {
    let opts = session_res.get("configOptions")?.as_array()?;
    for item in opts {
        let cat = item.get("category").and_then(|v| v.as_str());
        let id = item.get("id").and_then(|v| v.as_str());
        if cat == Some("model") || id == Some("model") {
            return id.map(|s| s.to_string());
        }
    }
    None
}

pub fn parse_acp_models(session_res: &Value) -> Vec<ModelInfo> {
    let mut out = Vec::new();
    if let Some(opts) = session_res.get("configOptions").and_then(|v| v.as_array()) {
        for item in opts {
            let is_model = item.get("category").and_then(|v| v.as_str()) == Some("model")
                || item.get("id").and_then(|v| v.as_str()) == Some("model");
            if !is_model {
                continue;
            }
            if let Some(options) = item.get("options").and_then(|v| v.as_array()) {
                for opt in options {
                    if let Some(group_opts) = opt.get("options").and_then(|v| v.as_array()) {
                        for sub in group_opts {
                            push_option_model(&mut out, sub);
                        }
                    } else {
                        push_option_model(&mut out, opt);
                    }
                }
            }
        }
    }
    if out.is_empty() {
        if let Some(arr) = session_res
            .pointer("/models/availableModels")
            .and_then(|v| v.as_array())
        {
            for item in arr {
                if let Some(id) = item
                    .get("modelId")
                    .or_else(|| item.get("id"))
                    .and_then(|v| v.as_str())
                {
                    let label = item
                        .get("name")
                        .and_then(|v| v.as_str())
                        .unwrap_or(id)
                        .to_string();
                    out.push(ModelInfo {
                        id: id.to_string(),
                        label,
                    });
                }
            }
        }
    }
    out
}

fn push_option_model(out: &mut Vec<ModelInfo>, item: &Value) {
    if let Some(id) = item.get("value").and_then(|v| v.as_str()) {
        let label = item
            .get("name")
            .or_else(|| item.get("label"))
            .and_then(|v| v.as_str())
            .unwrap_or(id)
            .to_string();
        out.push(ModelInfo {
            id: id.to_string(),
            label,
        });
    }
}

fn pick_reject_option_id(options: &Value) -> Option<String> {
    let arr = options.as_array()?;
    for kind_target in ["reject_once", "reject_always"] {
        for opt in arr {
            if opt.get("kind").and_then(|v| v.as_str()) == Some(kind_target) {
                if let Some(id) = opt.get("optionId").and_then(|v| v.as_str()) {
                    return Some(id.to_string());
                }
            }
        }
    }
    None
}

fn detect_agy_inline_warning(text: &str) -> Option<String> {
    for line in text.lines() {
        let trimmed = line.trim();
        let body = trimmed.strip_prefix('⚠')?.trim();
        let lower = body.to_lowercase();
        if lower.contains("quota") || lower.contains("429") || lower.contains("resource_exhausted") {
            return Some(format!("Antigravity CLI 额度受限：{body}"));
        }
        if lower.contains("verification") || lower.contains("auth") || lower.contains("login") {
            return Some("Antigravity CLI 需要登录或验证，请在终端运行 agy 完成登录".to_string());
        }
        if lower.contains("503") || lower.contains("capacity") || lower.contains("terminated") {
            return Some(format!("Antigravity CLI 暂时不可用：{body}"));
        }
    }
    None
}

fn friendly_acp_error(kind: CliKind, err: anyhow::Error) -> anyhow::Error {
    let raw = err.to_string();
    let lower = raw.to_lowercase();
    let name = kind.display_name();
    if lower.contains("not logged in") || lower.contains("auth") || lower.contains("login") || lower.contains("unauthor") {
        return anyhow!("{name} 未登录：请在终端运行 {} 登录后重试", kind.exe_name());
    }
    if lower.contains("free usage limit") {
        return anyhow!("{name} 免费模型额度已用完，请切换其他可用模型或改用 Codex");
    }
    if lower.contains("quota") || lower.contains("rate limit") || lower.contains("usage limit") || lower.contains("429") {
        return anyhow!("{name} 额度受限或请求频繁：{raw}");
    }
    err
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_acp_v1_config_options_models() {
        let sample = json!({
            "sessionId": "sess_1",
            "configOptions": [
                {
                    "id": "model",
                    "category": "model",
                    "type": "select",
                    "options": [
                        { "value": "gemini-4-flash", "name": "Gemini 4 Flash" },
                        { "label": "Group", "options": [{ "value": "claude-sonnet", "name": "Claude Sonnet" }] }
                    ]
                }
            ]
        });
        let models = parse_acp_models(&sample);
        assert_eq!(models.len(), 2);
        assert_eq!(models[0].id, "gemini-4-flash");
        assert_eq!(models[1].id, "claude-sonnet");
    }
}
