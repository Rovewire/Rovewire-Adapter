# Cline for Rovewire

1. Install the [Cline CLI](https://github.com/cline/cline/blob/cli-v3.0.77/apps/cli/README.md).
   Choose a release that supports `--acp`. With npm, run `npm install -g cline`.
   Rovewire Desktop supplies the adapter runtime.
2. Run `cline auth` under the same user account as Rovewire. Sign in with a
   method that [Cline supports over ACP](https://github.com/cline/cline/blob/cli-v3.0.77/docs/usage/acp.mdx),
   such as a Cline account or a ChatGPT subscription. Keep credentials in Cline.
3. Select Cline in Rovewire and start a session in an authorized workspace.
   Rovewire starts `cline --acp` for you.

Cline supplies the available models, Plan and Act modes, and the **Auto-approve
tools** setting. When Cline asks for approval, Rovewire shows its choices and
relays your answer. Cline decides whether to run the tool.

## Reopening a task

Cline CLI 3.0.77 creates a persistent task only after the first prompt.
Rovewire keeps an empty conversation as a draft until then. Cline can also
switch from Plan to Act when loading a saved task. If a background restart
changes a previously observed setting, the pending message fails before
being sent. Review the current settings before submitting it again.

Cline CLI 3.0.77 accepts only text in its ACP prompt handler, even though the
initial handshake reports support for images. Image input is unavailable
for this version so an attachment cannot be silently dropped.
