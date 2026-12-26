//! Interpret current owner replies; historical step success is never a live capability.
use crate::{
    companion_http::private_json, desktop_types::PreparationStatus, startup_log::DesktopLog,
};
use serde_json::{json, Value};
use std::time::Duration;

pub(crate) fn game_current(game: &Value, id: &str) -> bool {
    game["busy"] == false && game["running"] == true && game["preparationId"] == id
}

pub(crate) fn owner(log: &DesktopLog, body: Value) -> Result<Value, String> {
    private_json(
        log,
        "POST",
        "/runtime/desktop-preparation",
        &body,
        Duration::from_secs(5),
    )
}
pub(crate) fn snapshot(log: &DesktopLog) -> Result<Option<PreparationStatus>, String> {
    let value = private_json(
        log,
        "GET",
        "/runtime/desktop-preparation/status",
        &Value::Null,
        Duration::from_secs(5),
    )?;
    serde_json::from_value(value.get("task").cloned().ok_or("准备状态缺失。")?)
        .map_err(|_| "准备状态无效。".into())
}
pub(crate) fn mulnx_context(log: &DesktopLog, id: &str) -> Result<Value, String> {
    owner(log, json!({"action":"context","id":id}))
}
pub(crate) fn waiting_for_game(log: &DesktopLog) -> Result<bool, String> {
    Ok(snapshot(log)?
        .is_some_and(|task| task.entered && task.running && !task.steps.game && !task.cancelled))
}
