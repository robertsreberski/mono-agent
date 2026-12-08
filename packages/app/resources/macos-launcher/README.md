# macOS managed worker launcher

`launcher` is the unsigned universal input for the shared `Mono Agent.app` bundle. It
supports arm64 and x86_64 with a macOS 13 deployment target. End users do not
build it: the managed runtime ships these bytes and macOS signs the staged
bundle using `/usr/bin/codesign` with hardened runtime enabled. The npm tarball
stores this non-`bin` resource at mode `0644`; provisioning copies it into the
private bundle at mode `0700`. No package script runs or signs it at install time.

Rebuild with Xcode 27.2 (build 27B52, macOS 27.2 SDK):

```bash
/bin/bash packages/app/resources/macos-launcher/build.sh ./launcher.rebuilt
cmp packages/app/resources/macos-launcher/launcher ./launcher.rebuilt
```

The linker generates content-based UUIDs and omits the linker signature. CI selects
this Xcode build, checks both slices, and compares the distributable input byte
for byte. The installed signature instead binds the shared app's metadata and
resource-access entitlements. ABI 2 anchors the runtime to
`~/.mono-agent/launchers/Mono Agent.app/Contents/MacOS/Mono Agent` and accepts
only the managed worker or console grammar. The installed-definition reader
also recognizes the shipped ABI 1 per-service bundles and historical bare
workers. Do not copy new bytes into an installed bundle: that changes its ad-hoc
code identity and can require new grants for all managed services. Scheduled
recovery must preserve the published launch form. See the [security reference](../../../../docs/reference/setup-security.md#macos-privacy-identity-for-managed-services).
