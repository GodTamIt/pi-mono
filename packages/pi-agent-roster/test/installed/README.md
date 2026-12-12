# Installed-package compatibility smoke

`npm run smoke:installed` packs this workspace package, installs the tarball and the exact Pi 0.85.0 peers (including the npm Pi CLI) into one isolated package tree, and gives the process a fresh `PI_CODING_AGENT_DIR`. It also explicitly installs `@earendil-works/pi-server@0.85.0`, which Pi 0.85.0's public-root import transitively requires but its manifest does not declare. This fixture does not verify installation without that workaround.

The RPC process is launched with the extension-owned `--agent` and `--stack` flags to exercise installed primary selection.

The fixture then uses Pi's SDK with its deterministic faux provider to run the packed extension in-process. It covers foreground tool execution, service foreground/background execution, delayed queue admission, workspace tools, steering, nested delegation from a background child to its own background child with the roster's inert copy loaded in child sessions, retained and reconstructed resume, child JSONL isolation, lifecycle events, retention release, and parent/child shutdown without network access or credentials.

This is the compatibility gate for installed CLI resolution of internal/deep paths described in [Pi issue #8620](https://github.com/earendil-works/pi/issues/8620). The extension uses public-root imports only; run this fixture to verify compatibility with the exact 0.85.0 npm CLI. A failure is a publishing blocker: do not replace the npm CLI with an unbundled development entrypoint to make this check pass.
