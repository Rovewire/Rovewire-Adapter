# Kilo for Rovewire

Rovewire Desktop for Windows x64 supplies the runtime for this adapter.

1. Install the [Kilo CLI](https://kilo.ai/docs/code-with-ai/platforms/cli)
   with `npm install -g @kilocode/cli` or put the native Windows x64
   `kilo.exe` on `PATH`. Rovewire connects to the CLI even if you normally
   use the editor extension.
2. Run `kilo` under the same Windows account as Rovewire. Use `/connect`
   to authorize your provider and choose a model.
3. Select **Kilo** in Rovewire and start a session in an authorized
   workspace. Rovewire starts `kilo acp` using the Agent Client Protocol (ACP).

Kilo supplies the available models and agent modes, such as Code and Ask.
Permission presets appear separately when Kilo offers them. Rovewire
relays your answers to approval prompts. Kilo decides which tools run.

If discovery fails after an npm install, check for the matching
`@kilocode/cli-windows-x64` package or its `-baseline` variant. If a model
is missing, use `kilo models` in the project to see what the CLI offers.

Select the original workspace for older sessions. Rovewire imports user
and assistant text only from sessions Kilo can list and load over ACP.
