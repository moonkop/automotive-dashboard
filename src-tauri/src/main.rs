#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod can;
mod telemetry;

use tauri::Manager;
use telemetry::{Profile, Telemetry};

#[tauri::command]
fn ports() -> Vec<String> {
    can::ports()
}

#[tauri::command]
fn connect(
    port: String,
    profile: Profile,
    state: tauri::State<'_, Telemetry>,
) -> Result<(), String> {
    if !can::ports().contains(&port) {
        return Err("串口不可用，请重新插入 CANable。".into());
    }
    state.start(port, profile)
}

#[tauri::command]
fn disconnect(state: tauri::State<'_, Telemetry>) {
    state.stop();
}

#[tauri::command]
fn snapshot(state: tauri::State<'_, Telemetry>) -> telemetry::Snapshot {
    state.snapshot()
}

fn main() {
    tauri::Builder::default()
        .manage(Telemetry::default())
        .invoke_handler(tauri::generate_handler![
            ports, connect, disconnect, snapshot
        ])
        .on_window_event(|event| {
            if matches!(event.event(), tauri::WindowEvent::CloseRequested { .. }) {
                event.window().state::<Telemetry>().stop();
            }
        })
        .run(tauri::generate_context!())
        .expect("无法启动 Automotive Dashboard");
}
