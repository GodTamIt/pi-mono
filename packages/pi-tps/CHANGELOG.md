# Changelog

## 1.0.1

### Patch Changes

- 8628d1c: Relax Pi peer requirements to >=0.84.0, lowering the minimum and removing the upper bound.

## 1.0.0

### Major Changes

- Initial direct fork of summertime-wu/pi-tps@1.0.1, pinned to commit
  `0e1b4e2b274fb2170c980a6e87f9a4baebac4737`. Fix live TPS across the thinking-to-text
  transition using a shared generation interval without changing EMA smoothing. Support official
  @earendil-works Pi 1.0.4–1.1.x with TUI, RPC, and non-interactive mode handling, typed exports,
  package inspection, and focused and installed smoke tests.
