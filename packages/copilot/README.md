# GitHub Copilot for Rovewire

Rovewire Desktop for Windows x64 supplies the runtime for this adapter.

1. Install [GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli)
   with `winget install GitHub.Copilot` or `npm install -g @github/copilot`.
2. Run `copilot` under the same Windows account as Rovewire. Use `/login`
   with an account that has Copilot CLI access, or configure a
   [supported model provider](https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server)
   in Copilot CLI.
3. Select **GitHub Copilot** in Rovewire and start a session in an
   authorized workspace. Rovewire starts `copilot --acp --stdio`.

Copilot supplies the session's models and modes. When available, its
permission presets appear separately from modes such as Plan. Rovewire
relays approval prompts and your answers. Copilot decides what runs.

If models are missing, check provider access and your organization's
Copilot CLI settings. For older sessions, select the original workspace.
Copilot CLI 1.0.129 can rename a saved session after its first prompt
when the built-in /rename command is available. An empty draft has no
permanent title in the CLI.
A title can appear even if the CLI cannot replay the messages. Imports
include user and assistant text only.
