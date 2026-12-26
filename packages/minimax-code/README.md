# MiniMax Code for Rovewire

Rovewire Desktop for Windows x64 supplies the runtime for this adapter.

1. Follow the [MiniMax Code CLI installation guide](https://github.com/MiniMax-AI/minimax-code#quick-start)
   for Windows. Rovewire uses the installer's current release or a complete
   `@minimax-ai/code` npm installation. If discovery fails, select
   `mcode.cmd` from that installation.
2. Under the same Windows account as Rovewire, run `mcode login` for
   mainland China or `mcode login --region global` for a Global account.
   You can also configure your own provider in `mcode` with `/provider`.
3. Select **MiniMax Code** in Rovewire and start a session in an authorized
   workspace. Rovewire starts `mcode acp`.

MiniMax supplies the model choices and permission presets. Plan mode is
separate when available. Rovewire relays approval questions and your
answers. MiniMax decides which tools run.

If models are missing, check `/status` and `/model` in `mcode`. For earlier
sessions, use the original workspace and the same profile in both apps
(`MINIMAX_PROFILE` if set). Imports include only user and assistant text
the CLI can replay.
