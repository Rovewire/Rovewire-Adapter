# Hermes Agent

Rovewire starts the installed `hermes.exe` with the `acp` argument and exchanges Agent Client Protocol (ACP) messages over standard input and output. This adapter targets native Windows x64. Install and update Hermes, its ACP dependencies and any optional tools through [Hermes](https://hermesagent.com/docs/user-guide/features/acp).

1. In a terminal, configure the provider and model with `hermes model` in the Hermes profile you want to use.
2. Run `hermes acp --check` to verify that the ACP dependencies load. This does not test provider access.
3. Select Hermes Agent in Rovewire, choose the workspace and start a session. If discovery fails, check that the installed `hermes.exe` is on your PATH or in the Hermes installation's `bin` directory.

Hermes owns the profile, gateway, credentials and tool execution. Model choices, reasoning levels and commands depend on what the installed version advertises for the session. Edit presets apply to file edits. Hermes can still ask about sensitive paths or commands. Answer each prompt using the choices Hermes supplies.

The first session can take longer while Python loads Hermes and its gateway.
If startup fails, check the Hermes gateway status in the same profile and
refresh the session list before trying again. Rovewire leaves gateway
startup, shutdown and Python caches to Hermes.

After sending your first message, you can rename a saved conversation
when Hermes exposes its built-in /title command and lists the session.
Use /compress with an optional focus to summarize a long conversation.
Hermes decides which messages to retain in its active context.

The local acceptance profile uses a separate `HERMES_HOME` and a simulated OpenAI-compatible provider. It cannot establish that a real account, provider or optional tool works.
