//! Interpret current owner replies; historical step success is never a live capability.
use serde_json::Value;

pub(crate) fn game_current(game: &Value, id: &str) -> bool {
    game["busy"] == false && game["running"] == true && game["preparationId"] == id
}
