---
title: Releasing a desktop application for macOS
description: How DevKit builds, signs, notarizes, verifies and prepares for the update channel a Mac application with nested binaries, and what remains with the project.
type: architecture
status: active
created: 2026-11-22 08:24 +08:00
updated: 2026-11-24 22:53 +08:00
---

# Releasing a desktop application for macOS

A desktop application (Tauri and similar shells) often carries separate executables inside the
`.app`: a compiled Bun process (`bun build --compile`), helpers. Each of them is signed
separately and with its own entitlements, and before this module every project kept its own
sequence of `codesign`, `notarytool`, `stapler` and `spctl`. DevKit keeps it once:
`defineDesktopRelease` in the project's declaration and the `desktop` command of its runner.

## Declaration

```ts
export const desktopRelease = defineDesktopRelease({
  release: {
    id: 'example-desktop',
    appBundle: 'src-tauri/target/release/bundle/macos/Example.app',
    executable: 'Example',
    app: { entitlements: 'src-tauri/entitlements.plist', required: ['com.apple.security.cs.allow-jit'] },
    nested: [
      {
        path: 'Contents/MacOS/desktop-runtime',
        entitlements: 'src-tauri/runtime-entitlements.plist',
        required: ['com.apple.security.cs.allow-jit'],
        forbidden: ['keychain-access-groups', 'com.apple.application-identifier'],
      },
    ],
    signing: { identity: 'Developer ID Application: <name> (<TEAMID>)' },
    notarization: { keychainProfile: '<notarytool profile>' },
    update: {
      platform: 'darwin-aarch64',
      privateKeyFile: 'src-tauri/.updater/updater.key',
      channels: { dev: 'https://<dev origin>/api', prod: 'https://<prod origin>/api' },
    },
  },
  build: ({ version, channelUrl }) => ({
    argv: ['bun', 'run', 'tauri', 'build', '--bundles', 'app', '--config', JSON.stringify({ version /* , updater endpoint from channelUrl */ })],
  }),
  publish: async ({ receipt, packagePath }) => { /* upload to the project's own channel */ },
});
```

- A signature is accepted only from `Developer ID Application`; the team the check requires is
  read from the identity's name.
- `required` and `forbidden` are the binary's boundary: a JIT process without `allow-jit` crashes
  under the hardened runtime, and a helper needs neither the keychain nor the application's identity.
- The update channel is only https and not this machine: a build that looks for updates on itself
  or without TLS can no longer be fixed by an update.
- `build` is the project's command; DevKit passes it the version, the channel's name and its address.

## `desktop prepare`

```bash
bun scripts/release/runner.ts desktop prepare --channel prod --version 1.4.0 --notes "…" --output <directory>
```

The order of steps:

1. Checks that need no build: macOS, a known channel, an `--output` directory without a receipt,
   the update key in place, a clean tree (the commit is remembered), the identity in the keychain
   (`security find-identity`), the notarization profile (`notarytool history`). A refusal here costs
   seconds, not a build.
2. The build; the bundle's version (`CFBundleShortVersionString`) must match the requested one.
3. Signing with `codesign --force --timestamp --options runtime --entitlements …` from the inside
   out: the nested binaries, the deepest first, then the bundle. A container signed before its
   contents is broken by their signature.
4. Notarization: `ditto` into a zip, `notarytool submit --wait --output-format json`, `stapler staple`.
   `notarytool` exits with zero for a rejected submission too, so the verdict is the `status` field;
   everything except `Accepted` is a refusal with the submission id.
5. Bundle verification: `codesign --verify --deep --strict`; `CFBundleExecutable` from `Info.plist`
   equals the declaration's `executable`; the bundle and every nested binary have the identity, team
   and hardened runtime from `codesign -dv`; every binary has its entitlements from
   `codesign -d --entitlements - --xml` checked against its boundary; `stapler validate`; `spctl --assess` must
   name `source=Notarized Developer ID` — Gatekeeper exits with zero for another acceptance too.
   Entitlements are read by parsing the plist (`desktop/plist.ts`), not by searching for a key in the text: a key
   with the value `<false/>`, a key in a comment and a key of a nested dictionary do not count as granted, and
   an empty, truncated or non-XML answer is a refusal even with an empty boundary.
6. The update package: the system `/usr/bin/tar` with the system `PATH` for its compressor,
   `--no-mac-metadata --no-xattrs` and `COPYFILE_DISABLE=1` (a stray `._` file inside the bundle breaks
   the signature after unpacking; GNU tar from the user's `PATH` does not know these flags). The package
   is unpacked the same way the updater will unpack it and verified again, as in step 5:
   what is published is what was verified.
7. A minisign signature bound to the version (`tauri signer sign --app-version`); the key is passed
   only by path, `TAURI_SIGNING_PRIVATE_KEY*` are removed from the environment.
8. The commit has not moved; the package is written into `--output`, followed by the receipt `prepared-update.json`
   (`desktop-prepared-update/v1`: channel, its address, version, platform, commit, sha256, size,
   signature, `notarized`).

The channel does not change in the process. Any refusal leaves `--output` without a receipt.

The receipt is what makes the directory a prepared update: it is written last, without overwriting, and
names the package and its digest. A package without a receipt is the trace of a `prepare` killed between the two writes;
the next `prepare` replaces it. `prepare` does not touch a directory with a receipt and refuses before the build.

Options are parsed strictly: an unknown option, a repeat, an extra positional argument and an option without a
value are a refusal with usage before any step. A value may start with a hyphen (`--notes "-- fix"`),
but cannot be another option of the same command: `--output --signed-only` is a refusal, not a directory
with that name.

The channel address in the declaration and in the receipt is https without query, fragment and credentials, and not this
machine, however it is written: `localhost` with and without a dot, `*.local`, `127.0.0.0/8` in any
notation, `0.0.0.0`, `::1`, `::` and this machine's IPv4 addresses mapped into IPv6.

`--signed-only` is a build for one's own team: signed with Developer ID, not sent to Apple, and
notarization, staple and Gatekeeper are not checked; the receipt says `notarized: false`.

## `desktop verify` and `desktop publish`

- `desktop verify --app <path> [--signed-only]` — only the check of step 5 for a finished bundle.
- `desktop publish --receipt <prepared-update.json>` recomputes the package's sha256 and size, compares
  the receipt with the declaration and hands the package to its `publish`. The receipt must be of this application,
  with `notarized: true`, with the declaration's platform, with a channel the declaration names, and with the
  channel address the declaration gives it; a `--signed-only` build does not go to a channel. The channel is the project's server, so DevKit does not write it; without
  `publish` the command refuses with `desktop-release-publisher-undeclared`.
  `tauriUpdateManifest({ receipt, url, publishedAt })` assembles the static `latest.json`
  of the Tauri updater for a channel that serves the file.

## Proof boundary

The test `release/test/a-desktop-application-is-released-signed-and-notarized.test.ts` answers
every step the way a Mac answers and checks the order, the parsing of answers and the refusals. The
Apple tools themselves belong to Apple and run only on a Mac with an identity and a notarization
profile; a run on such a Mac is the consumer's acceptance.
