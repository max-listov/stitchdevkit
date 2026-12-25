---
title: A release an application can install
description: Seal a folder of built files into a stitch-release/1 release, verify it, and prove that its install.sh follows the contract.
type: architecture
status: active
created: 2026-12-22 22:45 +04:00
updated: 2026-12-25 07:38 +04:00
---

# A release an application can install

An application installs, updates and reads products through one installer,
`stitchkit/products/install`. It works with a product that releases by one contract, `stitch-release/1`.
The contract and its schemas belong to StitchKit (`stitchkit/products`, guide `llms/products-install.txt` in its package).
DevKit gives a product the publisher's half: `stitchdevkit/release/installable` and `devkit installable`.

This needs StitchKit 0.149.0 or newer, which has `stitchkit/products`. Nothing else in DevKit loads that module.

## Describe the product

The product's package exports its description from one entry. Data alone, checked by the type:

```ts
import type { ProductDescription } from 'stitchkit/products';

export const product = {
  id: 'demo-tool',
  label: 'Demo Tool',
  repository: 'example/demo-tool',
  command: 'demo-tool',
  publicKeys: { 'demo-2026': '-----BEGIN PUBLIC KEY-----\n…\n-----END PUBLIC KEY-----' },
} satisfies ProductDescription;
```

## Seal

Put the archives and `install.sh` into one flat folder and say what each file is:

```json
{
  "version": "1.4.0",
  "requires": [{ "tool": "bun", "version": "1.4.5" }],
  "assets": [
    { "name": "demo-tool-1.4.0-linux-x64.tgz", "kind": "package", "platform": "linux", "arch": "x64" }
  ]
}
```

```bash
devkit installable seal --product src/product.ts --folder dist/release --release release.json --key /secure/release.pem
```

It writes `manifest.json`, `SHA256SUMS` and `SHA256SUMS.sig`, then reads the release back.

| Rule | Refusal |
|---|---|
| Every file of the folder is declared; `install.sh` needs no entry | `installable-release-file-undeclared`, `-file-missing` |
| The folder is flat and holds regular files | `installable-release-file-unsafe` |
| One private key for every key that signs, and no other | `installable-release-key-missing`, `-key-unknown` |

- `fields` holds what the product adds to `manifest.json` of its own, such as `{ "flagDay": "2027-01-01" }`. A name the contract uses is refused. An asset may carry fields of its own too.
- `builtAt` is the moment of sealing unless the declaration says it. Say it when two builds of one commit must be the same release.
- Without `--key` the release stays unsigned: enough for `prove`, refused by `verify` and by every application.
- A key is never printed, and the reason a key was not read does not quote it.

**Change the key** by naming both keys in `publicKeys` and passing the second with `--second-key`. `SHA256SUMS.sig` then
holds two signatures in a row, 128 bytes. A reader written before the contract takes 64 bytes only, so sign with both once no such
reader is left.

**Keep a spare key** by naming it in `publicKeys` and saying which key signs: `--sign-with <key id>`, or `signWith: ['<key id>']`
in `sealInstallableRelease`. Every installed application then already knows the spare, and its private half can stay away
from the machine that builds releases. Without `--sign-with` a named key whose private half is absent is refused, so a
change of keys cannot quietly lose one of its two signatures.

`devkit installable verify --product <module> --folder <dir>` is the publisher's last look. It is stricter than an application:
every signature must be by a key the product names, and no file may be unlisted.

## Prove the installer

```bash
devkit installable prove --product src/product.ts --folder dist/release --older dist/older-release
```

`prove` runs `install.sh` of both releases in clean home folders. It seals copies of them with a key of its own, so it needs no
signing key and runs in an ordinary gate. The older release is one with a lower version whose installer follows the contract. Before
the first such release, build the tree once more under a lower version.

| Check | What has to happen |
|---|---|
| `first-install` | exit 0, the report says `installed`, the command answers its version |
| `bare-terminal` | the command answers its version with nothing but `HOME` and the programs of the system, Bun and Node not among them: that is the terminal of a clean machine |
| `brief-status` | `status --brief --json` prints one line of the contract and exits 0 |
| `update`, `repeat` | `updated`, then `noop` |
| `downgrade` | exit 2, the newer version stays |
| `damaged-file` | exit 3 for every file changed by a byte, with the checksums left alone and with them changed to match |
| `foreign-signature` | exit 3 |
| `another-version` | a refusal when `--version` is not the version of the folder |
| `two-signatures` | installed when the second signature is the one that matches |
| `interruption` | stopped half way, the moment the command is gone from the disk included, the command still works; after a killed run the next one is done |
| `two-at-once` | one installs, the other exits 2 |
| `family-installer` | `stitchkit/products/install` installs, updates and reads the product |

A folder made by the `mkdir` command is not a lock. The `mkdir` of uutils, the coreutils of Ubuntu 26.04, looks first and answers
success to both runs when the folder appears between its look and its call: 178 times of 1 500 on two processors, where GNU
`mkdir` never did. `two-at-once` runs with a `mkdir` that always loses this race. Let the shell itself create a file, which only
one of two runs can: `( set -C; printf '%s\n' "$$" > "$lock" ) 2>/dev/null`.

Every refusal must leave the installed version as it was and give its reason on the last line of stderr. A check that could not run
is `not-run`, and the proof is not green.

`prove` needs `/bin/bash`, `ps` and the usual `coreutils` beside Bun, and whatever the installer itself needs. The `oven/bun` images
have no `ps`: install `procps` in them. Without it no check runs, all are `not-run` and the reason names the program.

On macOS run it under an account that cannot write to `/Applications` when the installer puts an application there. That folder is
one for the whole machine, so clean home folders would share the application. `prove` sees both facts before it installs anything and
answers `not-run` with the reason.

The installer runs for real. The session bus and the runtime folder of the account are not passed to it, so a service of the user is
out of its reach. An installer that manages a service of the whole machine reaches it: prove such a product in a container or under
an account of its own. A product it requires is left out of the proof; Bun is not.

From code: `sealInstallableRelease`, `verifyInstallableRelease` and `proveProductInstaller` of `stitchdevkit/release/installable`.

## DevKit itself

DevKit releases by this contract ([publication.md](./publication.md)). `bun run installer:prove` assembles the tree and proves
`contrib/install.sh`; the clean runner of a release runs it after `release:smoke`.
