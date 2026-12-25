# Qoder adapter

On Windows x64, choose the Qoder CLI edition you use and sign in from a
Windows terminal. Both editions appear under **Qoder** in Rovewire. Rovewire
Desktop supplies the adapter runtime.

| Edition | Sign in | Native CLI | npm package |
| --- | --- | --- | --- |
| [Qoder](https://docs.qoder.com/cli/acp) | `qoder login` | `qodercli.exe` | `@qoder-ai/qodercli` |
| [Qoder CN](https://docs.qoder.cn/en/cli/acp) | `qodercn login` | `qoderclicn.exe` | `@qodercn-ai/qoderclicn` |

Rovewire looks for the CLI in the standard installation folders, on `PATH`,
in npm packages and in Qoder or QoderWork installations that bundle the CLI.
If both editions are installed, select the executable or npm package for
the edition you signed in to.

The CLI must support `--acp` for the Agent Client Protocol. It uses the
selected edition's login, personal access token or service account key.
Custom models still require Qoder authentication.
