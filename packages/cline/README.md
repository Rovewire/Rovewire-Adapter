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

## Choosing a model and mode

Rovewire lists models for the [active Cline provider](https://github.com/cline/cline/blob/cli-v3.0.77/apps/cli/src/acp/acpAgent.ts#L863-L895).
Model IDs keep their full spelling, including any slashes. To use another
provider, configure it in Cline and start a new session.

With Cline CLI 3.0.77, choose **Plan** or **Act** before sending the first
message. Cline [starts the session with that mode](https://github.com/cline/cline/blob/cli-v3.0.77/apps/cli/src/acp/acpAgent.ts#L694-L793).
The [native mode setter](https://github.com/cline/cline/blob/cli-v3.0.77/apps/cli/src/acp/acpAgent.ts#L536-L546)
cannot change the mode of an existing task. Rovewire shows that mode as
read-only after the first prompt and on reopened tasks. You can still
change the model and Auto-approve tools setting. To use a different mode,
start a new session and choose the mode before sending.

## Reopening a task

Cline CLI 3.0.77 creates a persistent task only after the first prompt.
Rovewire keeps an empty conversation as a draft until then. On a
[fresh connection](https://github.com/cline/cline/blob/cli-v3.0.77/apps/cli/src/acp/acpAgent.ts#L264-L294),
Cline loads a saved task in Act mode with its current provider and model
defaults. If a background restart changes a previously observed setting,
the pending message fails before being sent. Review the current settings
before submitting it again.

Cline CLI 3.0.77 can load a known task but does not publish an ACP
session list. You can reopen conversations started here. Other Cline
tasks do not appear in the project picker.

Cline CLI 3.0.77 accepts only text in its ACP prompt handler, even though the
initial handshake reports support for images. Image input is unavailable
for this version so an attachment cannot be silently dropped.
