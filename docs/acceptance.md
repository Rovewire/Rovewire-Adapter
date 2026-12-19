# Local R3 acceptance

Build all three packages (`pi`, `dsh`, `codex`) from one checkout as described in the [repository guide](../README.md) and [contributing guide](../CONTRIBUTING.md). For new host implementations, see the [adapter authoring guide](adapter-authoring-guide.md). Use isolated profiles, model endpoints and workspace grants. For each run record both commit IDs, actual versions, checksums and the complete test summaries.

1. In `packages/pi` run `PI_ROVEWIRE_REAL=1 npm test`. These tests use the installed CLI and a loopback model.
2. In `packages/dsh` set `ROVEWIRE_OWNED_UPSTREAM` to a local Rovewire checkout and `ROVEWIRE_OWNED_REVISION` to its reviewed full commit. Run `bash native/owned-gateway/build.sh` to build the Gateway and test bridge from that revision.
3. Set `ROVEWIRE_PI_HOST_GATEWAY_TARGET` to the debug binary directory if overriding Cargo's output directory. Set `ROVEWIRE_TEST_DSH_CONTROLLER` to the isolated controller's `lib/types` directory and `PI_ROVEWIRE_DIR` to the sibling Pi package. Run `ROVEWIRE_R3_E2E=1 npm test`. Require a passing line for each paired direction and inspect the path lists.
4. Separately verify streaming, questions, pausing, delivery, replay, refusal, saved bytes and the original DSH entry in a browser. Paired controller tests alone do not establish those results.

Use the Gateway's unchanged strict operation verifier to track missing routes. The historical version matrix is a separate check.

Run each controller with its matching platform modules. The DSH Bash process test requires Linux. The Codex on-disk qualification and the paired Windows test use a new local NTFS directory. A WSL share is unsuitable for the native database. Check test counts separately for every environment. Pairing a host does not prove every registered operation. Run the Gateway schema verifier with paired logs before assigning full coverage.
