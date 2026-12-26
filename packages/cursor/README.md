# Cursor adapter

On Windows x64, Rovewire needs a separate Cursor Agent CLI installation that
supports the Agent Client Protocol (ACP). Rovewire Desktop supplies
the adapter runtime.

1. Run `cursor-agent help acp` in a Windows terminal to confirm that your CLI
   provides the `acp` command.
2. Sign in with `cursor-agent login` or make a Cursor-issued `CURSOR_API_KEY`
   available to Rovewire. A third-party model provider key cannot replace
   [Cursor authentication](https://forum.cursor.com/t/can-i-use-provider-api-keys-with-cursor-cli-agent/149158).

Rovewire looks for complete releases under
`%LOCALAPPDATA%\cursor-agent\versions\<version>` and for `cursor-agent.exe`
in the installation folder or on `PATH`. For manual selection, choose
`cursor-agent.cmd` in `%LOCALAPPDATA%\cursor-agent` or the release's
`index.js` beside `node.exe`. `Cursor.exe` launches the editor.
