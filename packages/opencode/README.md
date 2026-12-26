# OpenCode for Rovewire

Rovewire Desktop for Windows x64 supplies the runtime for this adapter.

1. Download the [OpenCode CLI or Desktop](https://opencode.ai/docs/) for
   Windows x64. Use `opencode.exe` on `PATH` or the desktop installation's
   bundled `opencode-cli.exe`. Rovewire also recognizes complete npm
   installations of `@opencode/cli` and `opencode-ai`.
2. Under the same Windows account as Rovewire, run `opencode auth login`
   or use `/connect` in OpenCode to authorize your provider.
3. Select **OpenCode** in Rovewire and start a session in an authorized
   workspace. Rovewire starts [`opencode acp`](https://opencode.ai/docs/cli/acp/).

Modes such as Build and Plan select an agent. Permission presets appear
separately when OpenCode offers them. Rovewire relays your answers to
approval prompts. OpenCode decides which tools run.

If an agent or model is missing, check the project's OpenCode configuration.
Reasoning options depend on the model. To find an earlier session, select
its original workspace. Imports include only user and assistant text that
OpenCode replays when it loads the session.
