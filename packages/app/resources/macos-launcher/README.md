# macOS managed worker launcher

`launcher` is the unsigned universal input for the per-service app bundles. It
supports arm64 and x86_64 with a macOS 13 deployment target. End users do not
build it: the managed runtime ships these bytes and macOS signs each staged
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
for byte. The installed signature instead binds each bundle's own metadata and
resources. The `.app` filename matches the bundle display name so macOS can
show it even on prompt surfaces that use the filename. The unique, private
per-label directory and signed identity still anchor the executable lookup.
Do not rename an installed bundle or copy new launcher bytes into it: that changes
its ad-hoc code identity. The installed launcher freezes the environment
allowlists, web themes and worker argument grammar. Keep them compatible with installed launchers, or
bump the ABI and ship an explicit restart migration that verifies the new
bundle before stopping the old job, retains the old identity until the paired
publication succeeds, and explains the fresh macOS prompt. Scheduled recovery
must not perform that migration.
