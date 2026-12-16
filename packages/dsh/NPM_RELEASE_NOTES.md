# Distribution status

This checkout creates local tarballs. See [packaging](RELEASING.md).
Neither merges, tags nor releases in this repository publish to npm.
Use the appropriate target and verify its archive before passing it to
a consuming application.

The original 2026-12-03 registry check returned HTTP 404. That is
historical evidence only, not a claim about current package availability,
private stages or publisher configuration. The old publisher configuration
was not transferred. An npm registry release would require an independent
maintainer decision.

The [Web lab](docs/r1-native-dsh-lab.md#verification-split) is not a
Windows-native Desktop, Android or cross-device acceptance run.
