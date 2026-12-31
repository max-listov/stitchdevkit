---
title: One SDK package with ordinary dependencies
description: The package manager installs the SDK graph; self-containment is kept by the executable outputs.
type: decision
status: accepted
created: 2026-10-12 11:04 +07:00
updated: 2026-12-29 16:49 +04:00
---

# Decision

DevKit is installed as one `stitchdevkit` with separate `/release`, `/quality` and a native-free
`/runtime`. The required tool dependencies are declared as ordinary exact `dependencies`; the
package manager owns their placement, transitives and peer resolution. The application does not
declare the tool's internal dependencies and chooses its own StitchKit version on its own, or does
not use it.

The SDK archive contains its own JS, declarations, resources and documentation. The `devkitSupply`
field explicitly declares `devkit-package-supply/v1`, `package-manager` dependencies and a
`self-contained` updater. The supply is recognized only by this marker, not by a version number.
An archive without the marker is either the three-package peer installation of 0.223 and earlier
(the migration's input, see the consumer guide) or an exact `devkit-package-supply-unclassified`
refusal.

Archive admission keeps the digest, regular-file/type/mode/path checks and one frozen extraction
per doctor or updater call; the updater bootstrap applies the same check of members. The packer
verifies that every bare import of the emitted JS and declarations is declared in `dependencies`,
and records the runtime imports in `lib/package-imports.json`. Installed admission compares the
SDK's own bytes with the archive and the exact dependency pins, and resolves the recorded imports in
one process from the SDK owner. Global `overrides`/`resolutions` on an SDK dependency, a tsconfig
alias and a closer shadow installation that change this graph are refused with the name of their
source; the updater refuses before writing. A signed SDK archive does not prove that every
third-party file is unchanged.

Installing the SDK requires a registry or the package manager's cache; the updater and its launch
require no network. Dependency versions are fixed by the suite (exact pins in the signed archive),
by the application's `bun.lock` (resolution of transitive packages) and by the runtime evidence
receipt (`doctor`/`verifySelf` on the installed bytes). An application that imports a package from
the SDK's dependencies without a declaration of its own declares it itself: otherwise the import
depends on hoisting.

The only point where the tool reads the application's StitchKit is the public
`createNativePackaging` (`src/darwin-native-packaging.ts`): it chooses the native loader of the
application's program. The snapshot v1 protocol between the application and the node is DevKit's
own Zod schema and does not follow the version of the tool's StitchKit.

The updater is built separately as an executable with JS/native companions and the notices of the
real bundler inputs. Its runtime digest covers its own outputs and metadata; it is launched from the
extracted archive through `bun --no-install` before the consumer dependencies are installed.
Operational native programs use the loader of the SDK installation, application programs the loader
of their entrypoint. Two different physical loader installations in one program are not accepted.

Separate SDK packages, dependency facades and a standalone placement resolver are not the current
model.

The previous decision about three packages is superseded by this decision. The price is a shared SDK
update cycle and the ordinary dependency of the SDK installation on the package manager/registry.
This matches the synchronous release of the modules and separates library installation from the
self-contained delivery of executable programs.
