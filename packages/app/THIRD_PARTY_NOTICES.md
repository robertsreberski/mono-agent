# Third-party notices

## agent-browser CLI platform packages

`@mono-agent/app` declares these official agent-browser 0.45.0 platform
packages as exact optional dependencies. A package manager installs only the
one that matches the host. None of them is part of this package's own
tarball, none runs an install script, and Mono Agent never adds one to
`PATH`:

- `@agent-browser/cli-darwin-arm64@0.45.0`
- `@agent-browser/cli-darwin-x64@0.45.0`
- `@agent-browser/cli-linux-arm64-gnu@0.45.0`
- `@agent-browser/cli-linux-x64-gnu@0.45.0`

Each package contains one prebuilt `bin/agent-browser` executable, built by
the upstream project <https://github.com/vercel-labs/agent-browser> from
commit `f0a98351ec920bd826b22c98dacf8414f04b9832` (tag `v0.45.0`). The
packages are licensed under the Apache License, Version 2.0 (`Apache-2.0`),
as their package metadata declares; they ship no license file of their own.
The upstream `LICENSE` at that commit states "Copyright 2025 Vercel Inc.".

Each executable embeds axe-core 4.12.1,
"Copyright (c) 2015 - 2026 Deque Systems, Inc.",
licensed under the Mozilla Public License 2.0 (`MPL-2.0`).
Its source is available from <https://github.com/dequelabs/axe-core>.
axe-core includes components under the MIT License (colorjs.io,
core-js-pure, css-selector-parser, doT.js with portions of jQote2,
emoji-regex, es6-iterator, es6-promise, event-emitter, is-promise, lru-queue,
typedarray and weakmap-polyfill) and under the ISC License (d, es5-ext,
es6-symbol, es6-weak-map, ext, memoizee, next-tick, timers-ext and type).
The upstream repository keeps these notices in
`cli/src/native/a11y/LICENSE-axe-core.txt` and
`cli/src/native/a11y/LICENSE-axe-core-THIRD-PARTY.txt` at the commit above.
The executable also contains the Rust crates recorded in the upstream
`cli/Cargo.lock`, each under its own license.

Declaring these packages does not change `@mono-agent/app`'s GPL-3.0-only
license.
