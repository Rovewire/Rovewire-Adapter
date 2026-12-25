# Kimi Code for Rovewire

Rovewire Desktop for Windows x64 supplies the runtime for this adapter.

1. Install [Kimi Code CLI](https://github.com/MoonshotAI/kimi-code/blob/main/docs/en/guides/getting-started.md)
   with the Windows installer or `npm install -g @moonshot-ai/kimi-code`.
2. Under the same Windows account as Rovewire, run `kimi login` and complete
   browser authorization, or configure a provider and default model in Kimi.
3. Select **Kimi Code** in Rovewire and start a session in an authorized
   workspace. Rovewire starts [`kimi acp`](https://github.com/MoonshotAI/kimi-code/blob/main/docs/en/reference/kimi-acp.md).

Kimi supplies the models and thinking options. Its modes, including Plan
when available, appear as permission presets. Rovewire relays your answers
to Kimi's questions and approval prompts. Kimi decides which tools run.

A background question can stay open while you send another message on
the same connection. Answer it before releasing the session or switching
installations. Kimi can withdraw a question, and disconnecting closes its
pending form. Ordinary tool approvals remain attached to their original turn.

If discovery fails, select the current `kimi.exe` or npm installation.
The retired Python `kimi-cli` uses the same command name. If a model is
missing, run `kimi doctor` to check Kimi's configuration.

Let any running turn finish before reopening a session in its original
folder. Loading it can interrupt the turn. Imports include only the user
and assistant text Kimi replays.

### Network projects on Windows

If a selected share cannot provide file notifications, Rovewire starts
that Kimi process with the native file watcher disabled. Initial settings
and skills still load. To pick up later configuration or skill changes,
release and reopen the session. Local projects and shares that support
notifications keep their normal behavior. An explicit `KIMI_CODE_WATCH`
setting takes precedence.

Kimi Code 2.11.0 runs `/compact` in the background. Rovewire waits for the
native completion notice and supports instructions about what to retain.
If a project has a skill named `compact`, the separate context action
is unavailable because Kimi gives that skill precedence.

On Windows, Kimi Code 2.11.0 can reject a relative `Read` or `Write` path
inside a UNC project before requesting approval. Use the complete UNC file
path in that case. Rovewire forwards the native approval options and does
not change tool arguments or the project's permission mode.
