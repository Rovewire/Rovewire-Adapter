# ZCode for Rovewire

Rovewire Desktop for Windows x64 supplies the runtime for this adapter.

1. Install [ZCode Desktop](https://zcode.z.ai/en/docs/install) with its bundled
   CLI, or use a native `zcode.exe` that supports `app-server --stdio`.
2. Under the same Windows account as Rovewire, open ZCode and choose
   **Login with Browser** or **Use API key**. Select a model for the project.
3. Select **ZCode** in Rovewire and start a session in the authorized
   project folder. If Rovewire cannot find the desktop installation, select
   `ZCode.exe` so it can locate and start the bundled `zcode.cjs` app server.

ZCode supplies models, thinking levels and [permission presets](https://zcode.z.ai/en/docs/safety-confirm).
Plan mode is separate. Rovewire relays approval prompts and your answers.
ZCode decides whether to run each tool. A new session can be ready before
ZCode finishes loading the model list. Opening the picker joins the existing
query. If only the current model appears, reopen the picker after startup
and check the models available in ZCode for that project.

If ZCode offers **compact**, use it to shorten the current context. The
native action takes no extra instructions. When **goal** is available,
supply an objective. Use **goal resume** to continue a paused goal when
ZCode offers that option.

Read-only history requires app server support for loading saved messages
without activating the session. Imports include user and assistant text only.
If older messages are missing, open the original project in ZCode.
