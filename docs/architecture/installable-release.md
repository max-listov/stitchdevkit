---
title: A release an application can install
description: Seal a folder of built files into a stitch-release/1 release, verify it, and prove that its install.sh follows the contract.
type: architecture
status: active
created: 2026-12-22 22:45 +04:00
updated: 2026-12-28 02:37 +04:00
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

A repository with several products needs one more field, `tagPrefix: 'demo-v'`, in each product but the one GitHub shows as the
latest. Its releases are then tagged `demo-v1.2.3` instead of `v1.2.3`, publishing does not make them the latest release, and
the newest version is the highest one among those tags that has a release, without trial versions.

## Describe the installer

Every product of the family ships as one compiled program (`buildBunProgram`), directly or inside a compressed archive
with its assets; multiple services of one product are roles of that one program, never JavaScript files beside a
separate Bun runtime. A product whose release has one file for each system needs no `install.sh` of its own. It says
what differs, and DevKit writes the script:

```ts
import type { ProductInstallerDeclaration } from 'stitchdevkit/release/installable';

export const installer = {
  product,
  systems: ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64'],
  program: 'demo-tool-{system}',
  settle: ['install', '--settle'],
  setup: ['setup'],
} satisfies ProductInstallerDeclaration;
```

| Field | Meaning |
|---|---|
| `systems` | The systems a release has a program for. Another one is refused with exit 2 |
| `program` | The name of the program in a release: `{system}`, and `{version}` when the product wants it |
| `entry` | For an archive (`.tar.gz`, `.tgz`): the path of the command inside it, such as `bin/demo-tool` |
| `settle` | Arguments with which the installed command makes its service and its app follow its own version |
| `settleEarlier` | The same for released versions that know no `settle`, such as `['service', 'start']`. It runs only when one of them returns, and a service its owner had stopped may start then; never for a version that has once answered `settle`, and what that version says about the `settle` it does not know is shown only when this fails too |
| `leaveForEarlier` | Arguments with which the newer command hands over what it holds, just before such a version returns. For an earlier version that refuses to replace a newer agent or service. A code other than 0 keeps the newer version |
| `earlier` | How to know an installation from before this script whose command does not answer `--version`: [An earlier installation without a version](#an-earlier-installation-without-a-version) |
| `data` | What a new version may change so that the one before cannot read it, and how the product pauses for the copy: [The data return with the program](#the-data-return-with-the-program) |
| `setup` | Arguments of the questions for a person. They run only at a terminal, never with `--json` or `--from` |
| `darwin`, `linux` | What is different on a Mac or on Linux: any of `program`, `entry`, `settle`, `settleEarlier`, `leaveForEarlier`, `earlier`, `data` and `setup` |

A product that is another on each system says the common fields once and the others under the system. One release and one
`install.sh` serve both:

```ts
export const installer = {
  product,
  systems: ['darwin-arm64', 'linux-x64'],
  darwin: { program: 'demo-services-{system}.tar.gz', entry: 'bin/demo-tool', settle: ['install', '--settle'] },
  linux: { program: 'demo-agent-{system}' },
} satisfies ProductInstallerDeclaration;
```

A field under a system replaces the common one there. A field that one system must not have, such as `entry` of the archive above,
stands under the other system and not among the common ones. A command that has another name on each system is said in the product
itself, for whoever installs it: `command: { darwin: 'demo-ctl', linux: 'demo-agent' }`.

`install.sh` checks the signature and the checksums, refuses an older version, replaces `~/.local/bin/<command>` with one
rename and then runs `<command> <settle>`.

- **`settle` runs after a repeat too.** A run that was killed after the replacement left the old service, and the version of the
  command does not tell. So `settle` changes nothing when all is well, starts no service that its owner stopped and installs no part
  that was not there.
- **It has no time limit, and a signal waits for it.** It does not learn that an installer calls it.
- **A code other than 0 brings the previous version back**, with what the product names in `data`, and that one is asked to settle as well. The last line `settle` writes to
  stderr is the reason a person reads, so it is one sentence. When stderr is empty, the last line of stdout is taken, because releases
  made before this script may refuse there. An error printed as JSON over several lines ends in `}`, and that says
  nothing. The installer then exits with 1, whatever the code was.
- **Prove that a failing `settle` ends with its code**, in a test of the product that runs the built command: only the product can make
  its `settle` fail, and `devkit installable prove` does not see it. A command of StitchKit gives its code with `exitCode` of
  `defineCliCommand`; `process.exitCode` set inside one is lost, the program ends with 0, and a version that does not start counts as installed.
- **What `settle` writes to stderr is shown with code 0 too.** Use it when the service runs and something else needs a person. Its stdout
  is not shown.
- **An archive is unpacked into a folder of its own**, `~/.local/share/<id>/program/versions/<version>.<random>`, and the
  link `~/.local/share/<id>/program/current` leads to the one in use. `~/.local/bin/<command>` is a link to `current/<entry>` that stays the same.
- **`~/.local/share/<id>/program` belongs to the installer**: the versions, the previous program, the kept script and its notes. The
  product keeps its data beside it and never inside. When `~/.local/share/<id>` is not there yet, the installer makes it with mode 700; the
  mode of a folder that is there stays. A command that removes the product deletes this folder and `~/.local/bin/<command>`; one that
  moves the data to another account leaves the folder behind and installs there anew. The names inside may change, the folder does not.
- **Upgrading from an older installation that kept its own Bun runtime stays supported**: `--previous` can still return to that older version
  while it is kept, and the older Bun directory under `program/bun` is deleted automatically once the last version linking to it leaves.
- **Name files of the product through `current`** in a service definition and in every process that starts itself again. Bun resolves the
  link: `process.execPath`, `import.meta.url` and `process.argv[1]` name the folder of the version, and that folder goes.
- **A version is deleted a week after it was replaced**, and never while it is the last one before the current. A process that started with it
  can read its files until then.
- **A build of a working tree goes with the next installation.** Its version has a hyphen, such as `1.2.0-dev.3`. The one in use and the one
  before it stay, and so does one that a process still holds: it goes with the first installation after that process ended.
  - The installer asks `/proc`, and `lsof` where there is none. The build stays its week when they do not answer, and when another account
    runs a program with the name of the command.
  - What counts is an open file of the version, and the program of a process is one. Legacy versions that link to `program/bun` stay their week.
- **The version before this one returns with one command and no network**: `sh ~/.local/share/<id>/program/install.sh --previous`. The script
  there is the one of the installed release. A second call goes forward again, and a version that does not start gives way to the present
  one, as after an update. A product that carries the script as text offers it as a command of its own. An automatic update brings the
  newer version back, so a product that has one says itself when it waits.
- **A return has a word of its own in the report**: `{"action":"returned","fromVersion":"1.1.0","toVersion":"1.0.0"}`. `updated` always means a
  newer version.
- **A file of somebody else in the place of the command stays.** The installer exits with 2, names the file and gives the line that moves
  it away. The command counts as one of the product when one of these is true:
  - an installer of the product put it there. It keeps the checksums of its programs in `program/commands`, and the command of an archive
    is a link into `program`. So its own command is replaced even when it no longer starts;
  - it answers `--version` with a version in the first line, alone or after the `id`, the `label` or the name of the command:
    `demo-tool 1.2.3 (build 5)`. That is how an installation of another kind is known, and it is updated;
  - it leads into the folder that the product describes in `earlier`.
- **The first installation by this script can be undone too.** The command that was there, a file or a link of an earlier installation, is
  kept as it was, and `--previous` puts it back. It is asked with `settle` and then with `settleEarlier`, like every returned version.
  - `settle` leaves the files of the earlier installation alone, because the kept command may only start a program in them. A later release
    deletes them. When they are gone, `--previous` ends with 1, says that the previous version does not start, and changes nothing.
  - On macOS the first release by this script gives `createMacosService` no `installation`. The version before it refuses a service that
    carries the mark of another installation, and `--previous` would return the command and not the service.
  - A version that updated itself in a way of its own left nothing behind; the next run puts the script there, and the next update keeps
    the version before.
- **A product of one program is on the disk twice** after its first update, because the previous one is kept.
- **A repeat after a killed run ends its work and says so**: the report is `updated` with the version before, not `noop`, and that version
  can return.
- **After a killed update `--previous` returns to the version the update was replacing**, the last one known to work, at whatever step it was
  killed. When the command is that version still, its service is settled again and the report is `noop`. An update killed before it noted
  anything, during the download for example, has changed nothing, and then `--previous` is an ordinary return. A killed return is ended by the next one.
- **A return says what came back.** `settle` with code 0 means the service has the version of the command. `settleEarlier` proves less: an
  older version may find the service of the newer one at work and be content. So the installer then asks `status --brief --json` for `daemonVersion`,
  first the command that is back and then the one it replaced. When that is another version, or nobody knows it, the installer does not
  say that the version is back: `Only the command of Demo Tool returned to 1.0.0. Its service runs version 1.1.0.` The code is 0, because
  the command did return. A product with a service puts `daemonVersion` into its brief status.
- The arguments are plain words. Nothing in the declaration is read by the shell.
- **A release of a private repository is read with the account of `gh`.** The script asks GitHub without an account first and turns to
  `gh` after 401, 403, 404 and 429. The person signs in once with `gh auth login`; the script reads no token and keeps none. Signature
  and checksums are checked as always. Without an account the refusal names both reasons and the command to sign in.
  - The script itself is in the private release too: `gh release download --repo <repository> --pattern install.sh --output - | sh`,
    with the tag after `download` for a product with a `tagPrefix`.
  - A window or a service gives the script the folders of the system alone. So `gh` is also looked for in `/opt/homebrew/bin`,
    `/usr/local/bin` and `~/.local/bin`, after the PATH. The product and the PATH hint see the PATH of the person.
  - A release that is there without the file, such as one made before this installer, is said to be there and not to be installable. The script
    asks for the release itself (`repos/<repository>/releases/tags/<tag>`) and does not judge by the words of `gh`.
- `<ID>_RELEASE`, such as `DEMO_TOOL_RELEASE`, names another address of the release files, for example a mirror.

A program that updates itself may carry the script as text and run it with `/bin/sh -s -- --json`. `devkit installable script
--product <module> --output <install.sh>` writes it for the build, and `renderProductInstaller` returns it.

### The data return with the program

A new version turns the database into its own form and then does not start. The program before it cannot open that database any more, so
bringing back the program alone leaves a person with neither. A product that changes its data says where they are, and how it pauses and goes on:

```ts
data: {
  paths: ['.local/share/demo-tool/demo.db'],
  pause: ['install', '--pause'],
  resume: ['install', '--resume'],
},
```

- **`paths` start from the home folder** and are files or folders. The `-wal` and `-journal` that SQLite keeps beside a file go with it, and
  its `-shm` is made anew. A link is followed. Name the files and not the whole folder of the product: the installer has its own folder
  there, and a folder with a socket cannot be copied.
- **`pause` stops everything that writes there**, the service and the app, and remembers which of them ran. What its owner had stopped is not
  remembered. A process that it forgets may write into the file while it is copied.
- **`resume` starts what `pause` remembers**, waits until it answers and then forgets it. It goes by what is installed at that time: the
  definition of the service and the app that stand there, which may be those of the version before its own.
- **The newer of the two versions is asked for both**, also when it was not able to start. So the version that people have needs not know the
  words. Its own `settle` alone would leave the service as it finds it: stopped.
- **The order of an update**: `pause`, copy, replace, `settle`, `resume`. When one of the last two fails: `pause`, put the data back, put the
  program back, `settle` of that version, `resume`. While the service is paused `settle` starts nothing, so no version meets the data of another.
- **Without a copy nothing is replaced.** When `pause` ends with another code or the disk is full, the version that is there goes on.
- **The copy goes once the new version runs.** `--previous` a week later returns the program with the data of today, because older data
  would lose what was written since. A version that cannot read them gives way to the newer one again, and the data are as they were.
- **A killed update is ended first.** The next run asks the version that was left whether it runs. When it does not, the version before it
  and its data return, and then the run does its own work. An update killed in its pause goes on from it, and a return that was killed
  is ended without asking the newer version again.
- The copy lies in `~/.local/share/<id>/program/data` with mode 700. It takes no room where the file system can clone a file.

## Keep the build machine out of the release

A compiled program carries the paths of its sources. Look at every program and app before it is packed or sealed:

```ts
import { refuseBuildPath } from 'stitchdevkit/release/installable';

await refuseBuildPath({ path: 'dist/demo-tool-linux-x64', folders: [homedir(), repositoryRoot] });
```

It reads a folder with everything in it, looks for UTF-8 and UTF-16, and refuses with `installable-release-build-path`.

## List the licenses

`releaseLicenses` returns the text of `licenses.txt`: the product, every package its programs are really made of, and Bun.

```ts
import { readBunLicense, releaseLicenses } from 'stitchdevkit/release/installable';
import { buildBunProgram } from 'stitchkit/service-host';

const { inputs } = await buildBunProgram({ entry, outputPath });
const text = await releaseLicenses({
  product: { title: 'Demo Tool (MIT)', text: ownLicense },
  root: repositoryRoot,
  inputs,
  bun: { version: Bun.version, text: await readBunLicense(Bun.version) },
});
```

- `inputs` are the files the programs are made of; `buildBunProgram` returns them with the files a program carries. With several programs give
  the inputs of all. Add a file of a package that gets into the release in another way.
- `readBunLicense` reads the license of that version from the repository of Bun: its npm package has none.
- A file the build wrote itself, such as the `install.sh` the program carries, has no license of its own. Leave it out of `inputs`.
- An archive of resources may hold packages, and the bundler names only the archive. While its `.tar`, `.tar.gz` or `.tgz` is there, leave it
  in `inputs`: it is opened, and a package in its `node_modules` that is not listed is refused by name and version. Add the `package.json`
  of each. An app or an archive inside it is not opened, so name what they hold yourself.
- When a listed file is not there and another one of the list is, the refusal says that the build may have written it itself. When none
  of them is there, it asks for `buildFolder`.
- After a build of your own `inputs` are `Object.keys(build.metafile.inputs)`. Bun writes them from the folder the build ran in, and where
  that is not `root` it is `buildFolder`.
- `texts` holds the license of a package that ships no text or has no `license` in its `package.json`, by its name; `others` holds what is no package.
- It refuses with `installable-release-license-missing` when such a package is not in `texts`, when an entry of `texts` is not needed any more, and
  when a file belongs neither to the repository nor to an installed package.

### Programs written in Rust

No bundler lists the libraries of a Rust program, such as a Tauri window. Name the program as `cargo build` was asked for it:

```ts
rust: {
  programs: [{ folder: 'apps/window/src-tauri', targets: ['aarch64-apple-darwin'], features: ['tray'] }],
  texts: { objc2: objc2License },
},
```

- The list comes from `cargo metadata --locked` for the named `targets`: what the program is linked from, without the dependencies of its
  build and its tests. `Cargo.lock` holds the libraries of every system and says too much.
- Name `features` and `defaultFeatures: false` when the build has them: they decide which libraries are in it.
- Several libraries of one repository often ship no text. The refusal names all of them at once, and `rust.texts` holds what is missing.
- Run it where the program is built. Without `cargo`, or with a lock file that is out of date, it refuses. `rust.cargo` names a `cargo` that is not
  on `PATH`.

## Let Apple check the Mac programs

```bash
devkit installable notarize --product src/release.ts --folder dist/release
devkit installable notarize --product src/release.ts --path "dist/Demo Tool.app"
```

`--folder` takes the programs of every Mac that `installer` names, all at the same time. An app that a program carries, and what an
archive holds, is checked with `--path` before it is packed. A build script calls `notarizeRelease` for the same.

Standalone Mach-O binaries cannot carry a stapled ticket, so `codesign --verify --strict --check-notarization -R=notarized` verifies them online through `syspolicyd` and Apple CloudKit, where freshly accepted tickets may take several minutes to propagate. `requireNotarized` (and `publishInstallableRelease` / `devkit installable publish`) retries `exit 3` `test-requirement: code failed to satisfy` on standalone Mach-O targets with bounded backoff (15–30 s up to 6 minutes, printing progress lines) while failing immediately on `.app`/`.dmg`/`.pkg` containers and non-CloudKit signature errors.

The account at Apple is one of these, and without it the command refuses: a build for one's own machines does not call it.

| Where | What |
|---|---|
| `<ID>_NOTARY_KEY`, `<ID>_NOTARY_KEY_ID`, `<ID>_NOTARY_ISSUER` | The path of an App Store Connect key, its id, and the issuer for the key of a team |
| `<ID>_NOTARY_PROFILE` or `~/.config/<id>/notary-profile` | The name of a profile that `xcrun notarytool store-credentials` keeps in the keychain |

A Mac of a workflow has no signing identity. `devkit installable identity --import` puts the one of `APPLE_CERTIFICATE` (base64 of the
`.p12`) and `APPLE_CERTIFICATE_PASSWORD` into a keychain of its own, and `APPLE_NOTARY_KEY` into `$RUNNER_TEMP/notary.p8`. Run
`devkit installable identity --forget` at the end, also after a failure.

## Seal

Put the built files into one flat folder and say in the module of the product what a release holds:

```ts
export const release = {
  version,
  assets: [{ name: 'demo-tool-licenses.txt', kind: 'licenses', platform: 'any', arch: 'any' }],
} satisfies InstallableReleaseDeclaration;
```

```bash
devkit installable seal --product src/release.ts --folder dist/release
```

`--release <release.json>` names a file in its place, for a product that writes it during the build. A product with an `install.sh` of
its own puts it into the folder and lists its programs too.

When the module exports `installer`, `seal` writes `install.sh` into the folder and lists the programs itself: `assets` names only
what else is there. A folder without the program of a declared system is refused; `--partial` seals a build for one's own machines.

The key is found by the id of the product, so no project reads it by itself:

| Where | What |
|---|---|
| `<ID>_RELEASE_SIGNING_KEY`, `<ID>_RELEASE_PREVIOUS_KEY` | The keys as text, for a runner. The second only while the key changes; an unset secret is an empty text and counts as none |
| `<ID>_RELEASE_KEY` or `~/.config/<id>/release-signing.pem` | The file on a Mac of the publisher. `devkit installable new-key --product <module>` makes it once and prints the public half |
| `--key`, `--second-key` | Files the caller names |

It writes `manifest.json`, `SHA256SUMS` and `SHA256SUMS.sig`, then reads the release back.

| Rule | Refusal |
|---|---|
| Every file of the folder is declared; `install.sh` needs no entry | `installable-release-file-undeclared`, `-file-missing` |
| With `installer`, the program of every declared system is there, or `--partial` is said | `installable-release-incomplete` |
| The folder is flat and holds regular files | `installable-release-file-unsafe` |
| One private key for every key that signs, and no other | `installable-release-key-missing`, `-key-unknown` |

- `fields` holds what the product adds to `manifest.json` of its own, such as `{ "flagDay": "2027-01-01" }`. A name the contract uses is refused. An asset may carry fields of its own too.
- `builtAt` is the moment of sealing unless the declaration says it. Say it when two builds of one commit must be the same release.
- No key is a refusal. `--unsigned` seals without one: enough for `prove`, refused by `verify` and by every application.
- A key is never printed, and the reason a key was not read does not quote it.

**Change the key** by naming both keys in `publicKeys` and giving both. `SHA256SUMS.sig` then
holds two signatures in a row, 128 bytes. A reader written before the contract takes 64 bytes only, so sign with both once no such
reader is left.

**Keep a spare key** by naming it in `publicKeys` and saying which key signs: `--sign-with <key id>`, or `signWith: ['<key id>']`
in `sealInstallableRelease`. Every installed application then already knows the spare, and its private half can stay away
from the machine that builds releases. Without `--sign-with` a named key whose private half is absent is refused, so a
change of keys cannot quietly lose one of its two signatures.

`devkit installable verify --product <module> --folder <dir>` is the publisher's last look. It is stricter than an application:
every signature must be by a key the product names, and no file may be unlisted.

## Publish

```bash
devkit installable publish --product src/release.ts --folder dist/release --notes notes.md
```

It opens the GitHub Release `v<version>` for the commit of the checkout, on a Mac or in a job of a workflow, with the same checks:

1. The folder verifies as an application verifies it, and it has the program of every declared system.
2. On a Mac, Apple has notarized every Mac program and every Mach-O binary or `.app` bundle inside Mac archives (`.tar.gz`/`.tgz`). Another system cannot ask, and the command says so.
3. The checkout has no open changes. The tag names its commit, and the branch and the tag are pushed together. A job that a tag
   started stands on that commit already.
4. The files go into a draft. It opens only when GitHub holds exactly the files of the folder.

Without `--notes` GitHub writes the text from the changes. A run that stopped is run again and passes over what is done; a public
release is never rewritten. The command does not build, test or try the release: what comes before it, and on which machine, is the
order of the product. The stages are the ones of [release-library.md](./release-library.md).

### An earlier installation without a version

A released command may answer `--version` with its help, and no later release can change that. When its installation keeps the version in
the name of a folder, the product says so:

```ts
settleEarlier: ['install'],
earlier: { link: 'service/current', leadsTo: 'releases/{version}-*' },
```

- `link` is the link to the version in use, from `~/.local/share/<id>`. `leadsTo` is where it leads, from its own folder: `releases/{version}`,
  or `releases/{version}-*` when the version is followed by a hyphen and a build, as in `releases/0.6.1-570d5b9a1dfd`.
- The command is one of that installation when it is a link through `~/.local/share/<id>/<link>/`, or a script with one command, `exec` of a
  program there: `exec '/home/example-user/.local/share/demo-tool/service/current/bin/host' "$@"`. Its name alone says nothing, and a script that
  does more, or only mentions the folder, belongs to somebody else.
- `--previous` puts that command back as it was. Its service is started with `settleEarlier` and never with `settle`: a version that answers
  an unknown word with its help and the code 0 would seem to have done it. So `earlier` with `settle` needs `settleEarlier`.
- When that version refuses to replace something newer, such as an agent of the newer version, `leaveForEarlier` names the words for the newer
  command. It is still the command when it hears them, and it gives the agent back to the files of the earlier version. It hears them after a
  failed update too, so they change nothing when there is nothing to hand over. When they fail in `--previous`, the newer version stays, and
  `settle` makes it take back what it let go.
- The folder has to stay until nobody returns to that version. When it is gone, `--previous` ends with 1 and changes nothing.
- `prove` judges it when the module exports `installer`.

### An earlier command that needs Bun

An earlier command may be a script that begins with `#!/usr/bin/env bun`. Started by ssh, a window or a service, the installer has a PATH
without Bun, and such a command ends with 127 before it does anything.

- The installer then runs it once more with `~/.bun/bin`, `/opt/homebrew/bin`, `/usr/local/bin` and `~/.local/bin` after the PATH. What the
  command starts, such as its service, finds Bun there too. It holds for the update and for `--previous`.
- When it still does not start, the installer exits with 2, changes nothing and says so: the code and the words of the system, not that the
  command belongs to somebody else.
- After `--previous` the command needs Bun on the PATH of whoever calls it, as it did before the update.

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
| `return` | `install.sh --previous` answers `returned` with the older version, and once more with the newer one: over a release, over a command an installation of another kind left, and over a script for Bun while Bun is in `~/.bun/bin` and not on the PATH. An `install.sh` that offers no `--previous` is not judged |
| `changed-data` | a version that spoils everything named in `data` and does not start: the older one is back and runs, and its data are its own. Without `data` it passes and says that they stay changed |
| `damaged-file` | exit 3 for every file changed by a byte, with the checksums left alone and with them changed to match |
| `foreign-signature` | exit 3 |
| `another-version` | a refusal when `--version` is not the version of the folder |
| `refused-download` | asked without `--from`, with a web that answers 404: exit 3, and the same reason whether curl ends with 22 or, as the curl 8.14.1 of macOS 27.3 with `--retry`, with 0. An installer that does not ask curl is not judged |
| `foreign-command` | exit 2 over a file and over a link of somebody else in the place of the command, and both stay as they were |
| `earlier-installation` | a command that leads through the link of `earlier` and answers `--version` with its help is updated, and `--previous` puts it back as it was, twice; the same script that leads past the link is refused with exit 2. A product without `earlier` is not judged |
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

From code: `refuseBuildPath`, `releaseLicenses`, `readBunLicense`, `renderProductInstaller`, `notarizeRelease`, `requireNotarized`, `readNotaryCredentials`, `readReleaseKeys`, `sealInstallableRelease`, `verifyInstallableRelease`, `publishInstallableRelease` and `proveProductInstaller` of `stitchdevkit/release/installable`.

## DevKit itself

DevKit is one compiled program by this contract ([publication.md](./publication.md)): `scripts/release/installed-program.ts` describes it
and compiles it for every system. `bun run installer:prove` assembles the tree and proves its installer; the clean runner of a release
runs it after `release:smoke`.

`devkit` can be removed with `rm -r ~/.local/bin/devkit ~/.local/share/stitchdevkit/program`. Beside it lies nothing of a person.
