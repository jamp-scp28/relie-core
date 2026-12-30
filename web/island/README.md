# Relie Island for Windows

This optional GPUI companion uses the running Relie Core web server. It does not run a second backend.

1. Start Relie Web. In Voice settings save a Groq or DeepSeek transcription key and select a session. Windows speech uses the local SAPI default or a matching installed voice name. For cloud speech, choose the provider and supply its key. Its voice identifier is provider-specific.
2. From this directory run `cargo build --locked --release` with the Windows MSVC Rust toolchain and Windows SDK installed. Launch `target\release\relie-island.exe --workspace "C:\path\to\workspace"` or launch the executable and pick the workspace folder containing `.relie-core\web.json`.
3. Hold **Ctrl+Alt+S** to record up to 60 seconds. Releasing sends the clip for transcription and submits the transcript immediately to the selected session. Stop cancels local capture or playback, not an already submitted agent request. Exit closes the companion.
4. The amber offline indicator means the local connection is unavailable. The island retries automatically. No session means you need to bind a session in Settings.

New completed assistant replies in the selected session are read aloud. With cloud speech, reply text goes to the selected provider. Only use trusted workspaces. Keep .relie-core private and out of source control and shared backups. Local encrypted credentials and key material reside in the workspace.

## Verification

Run `cargo test --locked`. Before publishing, test the release build with a microphone and speakers, verify hotkey release and Stop, restart the server during a recording, and switch sessions to confirm no replay or wrong-session delivery. Verify the signed executable is attached to the latest GitHub release before advertising the download.

Run `node check-bridge.mjs` from this directory after the Rust tests to exercise the authenticated Rust client against a temporary Node server with synthetic audio and mocked speech providers.
