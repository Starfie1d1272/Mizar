//! Interpret current owner replies; historical step success is never a live capability.
use serde_json::Value;

pub(crate) fn game_current(game: &Value, id: &str) -> bool {
    game["busy"] == false && game["running"] == true && game["preparationId"] == id
}

#[derive(Debug, PartialEq)]
pub(crate) enum CameraEvidence {
    Ready,
    Prepare,
    Unconfirmed,
}
pub(crate) fn camera_evidence(game: &Value, id: &str, uncertain: bool) -> CameraEvidence {
    if !game_current(game, id) {
        return CameraEvidence::Unconfirmed;
    }
    match game["cameraLeaseReady"].as_bool() {
        Some(true) => CameraEvidence::Ready,
        Some(false) if !uncertain => CameraEvidence::Prepare,
        _ => CameraEvidence::Unconfirmed,
    }
}
