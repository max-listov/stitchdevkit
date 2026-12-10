---
title: Releasing a desktop application for macOS
description: How DevKit builds, signs, notarizes, verifies and prepares for the update channel a Mac application with nested binaries, and what remains with the project.
type: architecture
status: active
created: 2026-11-22 08:24 +08:00
updated: 2026-12-09 19:54 +04:00
---

# Releasing a desktop application for macOS

A desktop application (Tauri and similar shells) often carries separate executables inside the
`.app`: a compiled Bun process (`bun build --compile`), helpers. Each of them is signed
separately and with its own entitlements. DevKit owns the `codesign`, `notarytool`, `stapler`,
`spctl`, and LaunchServices sequence once: `defineDesktopRelease` in the project's declaration and
the `desktop` command of its runner (`devkit-release desktop …` or `scripts/release/runner.ts`).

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
  smoke: ({ executablePath, home }) => ({
    argv: ['bun', 'scripts/release-smoke.ts', executablePath],
    timeoutMs: 120_000,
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
- `smoke` is the project's start of the application unpacked from its update package. It exits zero
  once the application is up, by whatever that means for it (a health answer of its runtime, a ready
  line of its window, no process left after a kill). DevKit hands it the `.app`, its main executable
  and an empty home, and runs it offline (section «Offline start»).

## `desktop prepare`

```bash
bun scripts/release/runner.ts desktop prepare --channel prod --version 1.4.0 --notes "…" --output <directory>
```

The order of steps:

1. Checks that need no build: macOS, a known channel, an `--output` directory without a receipt,
   the update key in place, a clean tree (the commit is remembered), the identity in the keychain
   (`security find-identity`), the notarization profile (`notarytool history`), and the offline
   profile holding on this machine (section «Offline start»). A refusal here costs seconds, not a
   build.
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
   what is published is what was verified. The unpacked application then starts through the
   project's `smoke` offline; a start that fails is a refusal, and nothing is written.
   Before removing the scratch directory or writing output, `prepareDesktopUpdate` unregisters every
   unpacked `.app` bundle from macOS LaunchServices (`forgetUnpackedBundles` in
   `desktop/desktop-launch-services.ts`, delegating `lsregister -u` with a 60 s timeout to
   `forgetRegistration` from `stitchkit/service-host/macos`) so temporary unpacked bundles never leave
   `DEAD` records in `lsd`. `kLSApplicationNotFoundErr` (`-10814`) counts as already absent; any
   unexpected `lsregister` error on the happy path fails closed without writing the package or receipt.
   When an earlier step fails after unpacking, `finally` still attempts `forgetUnpackedBundles`
   best-effort and logs any cleanup failure without masking the primary error.
7. A minisign signature bound to the version (`tauri signer sign --app-version`); the key is passed
   only by path, `TAURI_SIGNING_PRIVATE_KEY*` are removed from the environment.
8. The commit has not moved; the package is written into `--output`, followed by the receipt `prepared-update.json`
   (`desktop-prepared-update/v2`: channel, its address, version, platform, commit, sha256, size,
   signature, `notarized`, and `smoke` with how long the offline start took).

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

## Offline start

The application starts under `sandbox-exec` with a profile that denies every outbound connection
except to this machine, and its children inherit it (`OFFLINE_SANDBOX_PROFILE`,
`release/src/desktop/desktop-offline-smoke.ts`). Loopback stays open because an application reaches
its own runtime and sidecars there. `HOME` and `CFFIXED_USER_HOME` name an empty directory of the
run, so the start sees no state of the releasing user. The smoke has five minutes unless it names
another `timeoutMs`. macOS `sandbox-exec` refuses setuid executables (for example `/bin/ps` fails
with `EPERM` / `Operation not permitted`), so a smoke script that inspects child processes must use
non-setuid tools such as `/usr/bin/pgrep`.

Before the build, the profile is proved on this machine, both ways:

- `curl --no-progress-meter --show-error --verbose` to `192.0.2.1` (TEST-NET-1, routed nowhere)
  under the profile must be refused by the sandbox, `Operation not permitted` (`--verbose` is
  required because macOS `curl` otherwise collapses the refusal into `Couldn't connect to server`).
  A timeout means the network is down rather than denied, and an answer means the profile is
  ignored; both refuse with `desktop-release-offline-profile-ineffective`, because an offline start
  on such a machine proves nothing.
- `curl` under the profile to a server DevKit starts on `127.0.0.1` must answer. A profile that
  refuses loopback too refuses with `desktop-release-offline-profile-blocks-loopback`, before an
  application fails for a reason that is not its own.

Projects that need the same offline start outside `desktop prepare` (for example local smoke gates
over a built `.app` bundle or manual verification of an unpacked update) import the same primitives
from `stitchdevkit/release` instead of copying the profile:

```ts
import {
  assertOfflineProfileHolds,
  OFFLINE_SANDBOX_PROFILE,
  offlineSandboxArgv,
  smokeDesktopApplication,
} from 'stitchdevkit/release';

await smokeDesktopApplication({
  release: desktopRelease,
  appPath: 'src-tauri/target/release/bundle/macos/Example.app',
  cwd: process.cwd(),
});
```

`smokeDesktopApplication` proves the profile with the same `assertOfflineProfileHolds` check,
allocates and cleans up a temporary `0o700` `smoke-home`, supports optional `executable` override
for variant bundles and optional caller-owned `scratch` (refusing an already-occupied `smoke-home`
with `desktop-release-smoke-home-occupied`), and writes no receipt. For custom commands outside a
`DesktopRelease`, call `await assertOfflineProfileHolds()` and wrap argv with `offlineSandboxArgv`.

## `desktop verify`, `desktop smoke` and `desktop publish`

- `desktop verify --app <path> [--signed-only]` — only the check of step 5 for a finished bundle.
- `desktop smoke --app <path>` — proves the offline sandbox profile and runs the declared `smoke`
  over any built or unpacked `.app` bundle via `smokeDesktopApplication`, writing no receipt.
- `desktop publish --receipt <prepared-update.json>` recomputes the package's sha256 and size, compares
  the receipt with the declaration and hands the package to its `publish`. The receipt must be of this application,
  with `notarized: true`, with the declaration's platform, with a channel the declaration names, and with the
  channel address the declaration gives it, with its offline start recorded; a `--signed-only` build does not go to a channel. A
  `desktop-prepared-update/v1` receipt was prepared before the offline start was part of `prepare` and
  refuses with `desktop-release-smoke-missing`: it is prepared again. The channel is the project's server, so DevKit does not write it; without
  `publish` the command refuses with `desktop-release-publisher-undeclared`.
  `tauriUpdateManifest({ receipt, url, publishedAt })` assembles the static `latest.json`
  of the Tauri updater for a channel that serves the file.

## Proof boundary

The test `release/test/a-desktop-application-is-released-signed-and-notarized.test.ts` answers
every step the way a Mac answers and checks the order, the parsing of answers and the refusals. The
Apple tools themselves belong to Apple and run only on a Mac with an identity and a notarization
profile; a run on such a Mac is the consumer's acceptance.
