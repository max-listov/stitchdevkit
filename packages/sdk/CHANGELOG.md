# Changelog

## 0.338.0 — 2027-01-01

A node whose run queue is never empty updates DevKit now, and a check that only looks at a screen no longer holds a place others wait for. A document can show an interface that is not built yet. The quality check refuses a Swift popover that grows out of the screen.

### ⚠️ Breaking changes

**Who must act:** Repositories with source in folders called `build`, `dist`, `vendor` or `.next`, repositories with Swift that show an `NSPopover` themselves, services that let other programs in with `createLocalClientStore`, documents with a `question` block, documents with a chart of the kind `parts`, programs that show documents or read `devkit doc check --json`, evidence copied from another task, documents in `research/`, `decisions/` and `architecture/`, projects that release with `conductPublication`, products that prove an installer of their own with `devkit installable prove`, projects that deploy with `stitchdevkit/release` on a StitchKit before 0.155.0, code that calls `wireServiceFailureOf` or passes `lockfileIntervalMs` to `startDesktopDevOwner`, and programs that read `devkit release-history --json` or `devkit run history --json`. What each of them sees and does is in [CONSUMER_BREAKING_CHANGES.md](./CONSUMER_BREAKING_CHANGES.md).

- Refuse `show(relativeTo:…)` of `NSPopover` in Swift, with the new rule `swift-popover-by-hand` of `devkit quality check` ([quality/README.md](./quality/README.md#swift)).
  - `// popover-place: <reason>` explains a direct call.
- Refuse a service that lets other programs in and keeps their rights in a shape of its own, with the new rule `client-rights-by-hand` of `devkit quality check` ([quality/README.md](./quality/README.md#the-rights-of-other-programs)).
  - `defineAccess` and `createLocalAccessStore` of StitchKit declare and ask for a right with its place, action and end. `rules.deferred` takes the rule with a reason.
- Refuse a `question` block in a document: it is drawn and answered only in the answer of an agent ([document-data-blocks.md](../../docs/architecture/document-data-blocks.md#strict-parsing-and-markdown-checking)).
- Know the block `mockup`, whose text is HTML and not JSON. Every view in `rules.documentBlocks.views` has to say whether it draws it ([document-data-blocks.md](../../docs/architecture/document-data-blocks.md#a-mockup)).
- Give a row of a `bars` chart one number or its parts, and refuse the kind `parts` in a document ([document-data-blocks.md](../../docs/architecture/document-data-blocks.md#a-chart)).
- Keep a release made in parts as one record. `conductPublication` takes the whole plan with `from` and `until`, requires `publishStage`, and can end as `paused`; `conductedStagesFrom` is removed ([release-observation.md](../../docs/architecture/release-observation.md#a-release-made-in-parts)).
  - Only the last stage of the plan writes `verified`. A second try after a failure is still a second record.
- Refuse a research, a decision or an architecture document that does not say what it is and how it stands. Any word passed before ([document-status.md](../../docs/architecture/document-status.md)).
  - Only documents written or changed from 2026-12-30 on are refused. The earlier ones are counted, and `devkit doc status` lists them.
- Refuse evidence whose manifest names another task than its folder, in `devkit quality evidence` and `devkit quality check` ([task-evidence.md](../../docs/architecture/task-evidence.md#quality-gate-enforcement)).
- List copies of releases made on other machines in `devkit release-history`, `--json` too, with the field `copy` and the outcome `unknown`. `readNodeReleases` and `node-release-history-read` answer them only when asked with `copies` ([release-history.md](../../docs/architecture/release-history.md#copies-of-the-releases-of-other-machines)).
- Take `workItemId` and `handoffId` out of `TaskCard`, and the answer `native-handoff` out of `devkit quality reply-to`: a task has one number, its `id` ([document-id.md](../../docs/architecture/document-id.md)).
  - A release names a task by that `id`, and by its file when it has none. `workItemId` in the header is no longer read.
- Refuse a header that does not begin with `title` and `description`, or has its `id` above another field, in `devkit doc check` and `devkit quality check`. `devkit doc order --write` puts them all in order ([document-id.md](../../docs/architecture/document-id.md#the-order-of-a-header)).
- Answer `id` in `TaskCard`, and `ids` and `linksNotChecked` in `document-check/v1` of `devkit doc check --json`: `TaskCardSchema` and `DevkitDocOutputSchema` of an earlier DevKit refuse them.
- Answer `batches` in `readNodeQueue()` and `devkit queue --json`: `NodeQueueSnapshotSchema` of an earlier DevKit refuses it.
- Answer `compressor` in `readNodeQueue()` and `devkit queue --json`: `NodeQueueSnapshotSchema` of an earlier DevKit refuses it.
- Answer `id` for each waiting run in `readNodeQueue()` and `devkit queue --json`: `NodeQueueWaiterSchema` of an earlier DevKit refuses it.
- Rename the statuses `open` and `concluded` of `ResearchStatusSchema` to `waiting` and `completed`.
- Answer `sections`, `statuses`, `reviews` and `headers` in `document-check/v1` of `devkit doc check --json`: `DevkitDocOutputSchema` of an earlier DevKit refuses it.
- Read the files of Git in folders called `build`, `dist`, `vendor` and `.next` in `devkit quality check` and `devkit quality owner-leaks` ([quality/README.md](./quality/README.md#folders-called-like-build-output)).
  - What Git ignores is output and stays unread. The name decides only in a tree without Git.
- Answer `flakes` in `NodeRunHistory` and in `run-history/v1` of `devkit run history --json`: the schema of an earlier DevKit refuses it.
- Keep the usual time of a run for each repository of a project, and list them apart with `repository` in `run-history/v1` ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md#how-long-the-runs-of-a-label-take)).
- Remove `wireServiceFailureOf` from `stitchdevkit/release`: `extractWireServiceError` and `classifyWireFailure` of `@stitchwire/client` read an error of any installed copy of the client.
- `devkit installable prove` has one more check, `refused-download`: an installer that asks the web gives the same reason when curl tells of a 404 with its exit code and when it does not ([installable-release.md](../../docs/architecture/installable-release.md#prove-the-installer)).
- Remove the option `lockfileIntervalMs` of `startDesktopDevOwner`: the owner is told when a lockfile changes.
- Require StitchKit 0.155.0 or later where an entry that bundles `stitchdevkit/release` is built.

### Added

- Let one session start the runs of a repository several sessions write in, with `devkit batch open` ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md#one-session-starts-the-runs-of-a-batch)).
  - The others are refused before the line, from a copy of the tree too. Runs without a place and the labels named with `--open-to-all` go as before.
  - After `devkit batch check` heavy runs of other projects wait and are told until when.
  - `devkit run guard` is a hook for the program an agent works in: it refuses a bare `tsc` where the repository has a common type check.
- Close a task when its code is written, with `devkit task written`: its open acceptance goes word for word into one list of the batch ([task-cards.md](../../docs/architecture/task-cards.md#one-list-of-checks-for-a-batch)).
  - Every item says what proves it: words, or a run that ticks it by itself when it passes.
- Refuse a tag while a check of that list is open, or was proven on another tree, in the release of a library and with `devkit task shippable` ([task-cards.md](../../docs/architecture/task-cards.md#a-release-waits-for-the-list)).
  - What is seen only after the release holds nothing and is counted.
- Tell a program at once that a run has ended, with `followNodeRunChanges` and `readNodeRunChanges` of `stitchdevkit/release/run-observation` ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md#a-program-is-told-that-a-run-has-ended)).
  - A program that was off goes on from its last cursor and gets what it missed, up to 30 days back.
- Link to a document of another repository from a text, as `[title](owner/repository:<task>.md)` or `[title](owner/repository:docs/<path>.md)` ([document-media.md](../../docs/architecture/document-media.md#cli-commands-devkit-doc)).
- Give every document and task of a private working repository a number that never changes, in the field `id` ([document-id.md](../../docs/architecture/document-id.md)).
  - A repository that checks itself with an earlier DevKit gets none until it is updated: that version refuses the field. A task in `docs/outbox/` gets none either: the project it goes to gives it.
  - Only a repository with `identity.policy: own-private` has them. In a public one and in the source a client reads nothing is written, and the field `id` is refused.
- Put the header of every document in one order with `devkit doc order --write`: `title`, `description`, the rest as it was written, and the number on the last line ([document-id.md](../../docs/architecture/document-id.md#the-order-of-a-header)).
- Read a work whose header describes its own fields with `readWorkFile(text)` of `stitchdevkit/quality/work-file` ([work-file.md](../../docs/architecture/work-file.md)).
- Finish the evidence of a task from its shots with `devkit evidence build` ([task-evidence.md](../../docs/architecture/task-evidence.md#devkit-evidence-build)).
- Keep an encrypted copy of the work no remote has on another machine, with `devkit backup` ([work-backup.md](../../docs/architecture/work-backup.md)).
  - Nothing in a repository is written, not even its index. Secrets are told by their name, left out and listed. An hour without changes adds nothing.
  - The settings `work-backup` and `work-backup-leave-out` name the store, the key, the limits and what is not copied.
- Follow a live log without asking for it: `followTargetLogs` and `followObservedTargetLogs` of `createRuntimeOwnerWireClient`, and `followHostAppsLogs` for managed applications ([host-apps-operator.md](../../docs/architecture/host-apps-operator.md#following-a-log)).
- Say which hosts this machine can release to only while an ssh agent of another computer answers, with `devkit doctor --release-hosts` ([managed-deployment.md](../../docs/architecture/managed-deployment.md#how-devkit-enters-a-host-over-ssh)).
- Read only the changed files again in `devkit quality check`; `--fresh` reads all of them ([quality/README.md](./quality/README.md#a-check-does-not-read-unchanged-files-again)).
  - A clean file is known by its content, the rules and the code of DevKit. A finding is never answered from the memory.
- Hear of each release at once, with the release in the signal: `node-release-news/v1` on the topic of the node, for deployments, publications and failures ([release-observation.md](../../docs/architecture/release-observation.md#a-release-that-arrives-without-asking)).
- Say why a release failed with `devkit release-history note`, and read it with the release and in the signal ([release-history.md](../../docs/architecture/release-history.md#why-a-release-failed)).
- Say which commits a release brought: `commitSubject`, `commitCount` and `commits` in the release history, for deployments and publications ([release-history.md](../../docs/architecture/release-history.md#what-a-record-holds)).
- Say what waits for a release: `devkit release-history upcoming`, and `upcoming` of `node-release-history-read` ([release-history.md](../../docs/architecture/release-history.md#what-waits-for-a-release)).
- Say which version of a package each project of a machine asks for and which one it has, with `packages` of `node-release-history-read` ([release-history.md](../../docs/architecture/release-history.md#who-uses-a-package)).
- Name the log and the receipt of a deployment: `logs` of a release asked for by `id`, and `liveLog` while it goes on, in the history and in the signal ([release-history.md](../../docs/architecture/release-history.md#what-a-record-holds)).
- Start one run for any number of tasks: `--task` of `devkit run` and `devkit queue describe` had a limit of 20 ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md#what-a-run-is-for-and-what-it-will-do)).
- Say whether what a task needs published is published, with `devkit task published`, by the releases the machine knows ([task-result-publication.md](../../docs/architecture/task-result-publication.md#answered-by-the-release-history)).
- Keep the releases of other machines after those machines are gone: the setting `take-releases-from` names them, and each release is read at its signal ([release-history.md](../../docs/architecture/release-history.md#taken-from-a-machine)).
- Keep a deployment on the machine that launched it as well, from its start to its end, failed ones and rollbacks too ([release-history.md](../../docs/architecture/release-history.md#launched-onto-another-machine)).
- Give a new node its readers and the topic of its releases at install: `devkit apps-install --node-observation-declaration <file>`, one file for every node of a fleet ([host-apps-operator.md](../../docs/architecture/host-apps-operator.md)).
- Show an interface in a document with the block `mockup`: a piece of HTML with its own style ([document-data-blocks.md](../../docs/architecture/document-data-blocks.md#a-mockup)).
- Hear how each read of a node went on the wire with `onTrace` of `createNodeObservationWireDelivery` ([node-control-plane.md](../../docs/architecture/node-control-plane.md)).
- Say when a version came out with `publishedAt`, in the release history, in the publication journal and in `readNodePublications` ([release-observation.md](../../docs/architecture/release-observation.md#a-release-made-in-parts)).
- List the research that waits for a decision, and the documents that do not say how they stand, with `devkit doc status` ([document-status.md](../../docs/architecture/document-status.md#the-list)).
- Say in the step of `devkit task` and `devkit doc check` which task or document it was about ([devkit-cli.md](../../docs/architecture/devkit-cli.md#what-a-command-did-for-the-program-that-started-it)).
- Count what was taken from a research with `readResearchPlan`: its items, which of them were measured before and after or rejected, and the share of them. `devkit doc check` refuses an item that is ticked without both numbers ([document-status.md](../../docs/architecture/document-status.md#what-was-taken-from-a-research)).
- Say in the header of a document who has read it, with the rows of `reviews` ([document-status.md](../../docs/architecture/document-status.md#who-has-read-it)).
- Require sections of the text of a task with `rules.requiredSections` of the passport, such as `origin` ([passport.md](../../docs/architecture/passport.md#rulesrequiredsections--the-sections-a-live-task-must-have-from-a-threshold)).
- Let a run that mostly waits for a screen, a phone or a virtual machine take the place of that resource, and no ordinary one ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md#a-light-run-takes-the-place-of-its-resource)).
- Start no run beside another one on an overloaded machine ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md#no-run-starts-on-an-overloaded-machine)).
  - The new setting `load-limit` is the load average for each processor from which a run waits, 4 unless set. 0 asks nothing.
  - The new setting `swap-limit` does the same from so many gigabytes of used swap, while the machine still writes to it. It asks nothing unless set.
- Let the runs that fit go before one whose memory is not free ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md#no-run-starts-on-an-overloaded-machine)).
  - It is passed for half an hour at most. Then no other run starts until it has its turn. One that was raised, or whose delivery goes first, is not passed.
- Hold new runs and stop the newest one before a Mac runs out of room for compressed memory ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md#the-newest-run-is-stopped-before-the-mac-is)).
  - From 40% a new run waits beside another one until the share is below 30%. From 60% nobody starts and the newest run of the queue is stopped, with the reason in its output and as `aborted` in the history.
- Stop a run on a Mac whose processes hold more memory than the new setting `run-memory-limit` says ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md#a-run-on-a-mac-has-a-limit-too)).
  - The run says `run-memory-exceeded` with the figures and the largest process. A run that names more with `--memory-mb` may hold that much. No run is stopped unless the setting is set.
- Name who loads the machine beside the queue when a run waits for the load.
- Refuse a run at once when a check is known to fail on the same files, with `devkit run --unless-failed <label>` ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md#a-run-is-not-started-behind-a-check-known-to-fail)).
  - It ends with code 75 and `run-check-known-failed`. Files nobody checked let the run go on.
- Say when a run ends otherwise than the last one on the same files. The run says `flake` at its end, and `devkit run history` and `readNodeRunHistory()` count them, for the runs kept before too ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md#how-long-the-runs-of-a-label-take)).
- Export the contract of a CI run alone from `stitchdevkit/release/ci-run`, safe for a browser. A program that only shows a CI run loaded 14.5 MB of `stitchdevkit/release/contracts` for it, and loads 1.2 MB now ([package-boundaries.md](../../docs/architecture/package-boundaries.md)).
- Export `hostAppsPlatformPaths` from `stitchdevkit/release/read-only` and `RuntimeResourceSchema` from `stitchdevkit/release/node-control`. A resident program that needed only a path loaded all of `stitchdevkit/release`, about 90 MiB of memory more ([package-boundaries.md](../../docs/architecture/package-boundaries.md)).
- Replace a waiting run when its session starts the same command again ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md#a-check-started-again-replaces-the-one-that-waits)).
- Keep short runs that take 1.5 processors or more out of the place for short runs ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md#short-runs-do-not-wait-for-long-ones)).
  - They still go before the long runs. The new setting `short-place-cores` changes the number, and 0 asks nothing.
- Count the parts of a check that passed in several runs of one delivery together, and answer the same for a board with `answerCheck(check, runs)` ([task-cards.md](../../docs/architecture/task-cards.md#a-task-that-waits-for-a-run)).

### Changed

- Hold 3 to 4 MB in a waiting `devkit run` instead of about 57: while its turn is not near, its process is a bare Bun, and `devkit run` again when it comes ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md#a-waiting-run-sleeps-without-its-program)).
  - The PID, the output, the exit code, the waiting time and the step it is shown as stay the same. The next in the line stay awake.
- Update `@stitchwire/client` to the one that takes only the small parts of StitchKit it uses. It adds about 13 MB to a program instead of 34.
- Update `stitchkit` to 0.155.0. On a Mac the question whether a process still lives no longer starts a `ps`.
- Start a release runner with the command it is asked and not with all of them ([package-boundaries.md](../../docs/architecture/package-boundaries.md#a-runner-loads-the-command-it-is-asked)). `lock-file` took 0.56 seconds of a processor on one server and takes 0.18, and each release asks several such questions.
- Look for builds outside the queue of a Mac without `ps`. Every active run and `devkit doctor` started one each second they measured. `ps` is asked only when a program of another account may be a build. The memory of such a build is now its footprint.
- Read the memory, the start and the processor time of a launchd job from `libproc`. The snapshot of the applications started a `ps` for each of them.
- Take a place as soon as it is given back. The next run asked every five seconds, and the place stood empty meanwhile.
- Wait for what changes instead of asking for it by the clock ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md#one-line-for-the-node-in-the-order-the-place-is-given)).
- Take one more record of a release into the index of a node without reading the index again ([release-observation.md](../../docs/architecture/release-observation.md#node-delivery-index)).
- Start runs beside others one by one, at least 15 seconds apart, each judged by the load as it is then ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md#no-run-starts-on-an-overloaded-machine)).

### Fixed

- Count memory promised to a run that has just started as taken, on a machine without budgets ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md#no-run-starts-on-an-overloaded-machine)).
- Put a new field under the whole description of a document, when the description has an empty line in it. `devkit quality stamp` and `devkit task` wrote the field between its paragraphs, and the header could not be read.
- Take the name of the account from the machine and not from the variable `USER`. Without the variable, as in a service or a timer, the account was `unknown`: the timers of a user could not be asked, and a request of `devkit apps` was written down under that name.
- Install a private release on macOS 27.3. Its curl 8.14.1 with `--retry` ends with 0 after a 404, so the shared `install.sh` took a file it had not got for a downloaded one, never asked `gh` and blamed the signature. It now judges an answer by its HTTP code too.
  - A release made before has the old `install.sh` in it. The next release of the product brings the new one.
- Know a dependency as published when the release named it by its file. `devkit task` asked the history of releases for UUIDs only, so a task without one waited for good after it was out.
- Start a run when the resource it waits for is free ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md#a-waiting-run-sleeps-without-its-program)).
- Write a draft for another project with `devkit task new --backlog docs/outbox/<recipient>` where drafts lie, `docs/outbox/<recipient>/<task>.md`. It went into a folder `inbox` below, and the command ended with `task-not-found` after it had written the file.
- Name the closed tasks a release has no room for. A release holds 64, and the rest was cut by file name without a word, so a project that waited for one of them was not told ([release-observation.md](../../docs/architecture/release-observation.md)).
- Leave a `package.json` in a folder of fixtures alone in `devkit preview add` and `retire`, with a lockfile or without ([dev-delivery.md](../../docs/architecture/dev-delivery.md)).
- Give a plan opened with its own `progressRoot` a number and a name of its own. Inside `devkit run` it took those of the run around it, which is kept in another root.
- Keep one open lock file in a waiting run on a Mac, however often it sleeps. Each sleep left copies.
- Read the log file of a target and of an operation without repeating the end of a line, and past a line longer than one page ([host-apps-operator.md](../../docs/architecture/host-apps-operator.md#following-a-log)).
- Go on from the cursor an empty journal was answered with, instead of calling the first entries of the unit `truncated`.
- Restart a desktop app under development when its lockfile is written at the moment it is read ([desktop-dev-supervisor.md](../../docs/architecture/desktop-dev-supervisor.md)).
- Read the log of a release past a line longer than one page ([release-observation.md](../../docs/architecture/release-observation.md#a-running-stage-has-a-log)).
- Remove what Next.js left in a sleeping stand, whatever its directory is called ([dev-stands.md](../../docs/architecture/dev-stands.md#what-nextjs-left-in-a-stopped-stand)).
- Run a plan of several steps in one systemd unit. Each step opened the unit of the run again under the same name, and a run failed at random between two steps that had passed: `Unit devkit-run-….scope was already loaded`.
- Keep the runtime switches of the resident reader from the programs it starts. They ran without the timed garbage collection too.
- Say the code of a refusal once in the `reason` of a release. A deployment refused for its gate read `release-gate-unproven: release-gate-unproven: …`, in the release history and in every message made of it.
- Find a task that another session moves at this moment. It stands in two folders for some milliseconds, and `devkit task take` of the second session was refused with `task-ambiguous` instead of being told who has it.
- Keep a header readable whose lists are not indented. `devkit quality stamp` put a new field between the name of the list and its rows, and a new participant above the earlier ones, and the header was no YAML any more.
- Generate a Prisma client every account can read. `devkit prisma generate` left its files `0600`, so a service with a `User=` of its own stopped with `EACCES` on what root had generated ([prisma-generation.md](../../docs/architecture/prisma-generation.md#watch-safe-atomic-replacement)).
  - A client left so by an earlier version is opened by the next `devkit prisma generate`, also when it is current.
- Keep the mode of `package.json`, `.passport.json`, `biome.json` and the other files of a project that `devkit preview`, `devkit consumer update` and `devkit quality` edit: they became `0600`.
- Install packages so that every account can read them, whatever the `umask` of the shell. `devkit deps`, `devkit preview`, `devkit consumer update` and `devkit vendored` closed `node_modules` and the package cache of the machine to a service with a `User=` of its own.
- Write a run with a plan of steps once into `history/runs/*.jsonl`. Its plan wrote a line without `usage` a moment before the run wrote its own, so a program that read the files itself counted the run and its time twice ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md#how-long-the-runs-of-a-label-take)).
- Tell the tasks that wait for a run its result when the run stands in a copy of the tree: they are looked for where the machine keeps the project of `--project`, and a project found nowhere is said.
- Refuse a document whose header is not YAML in `devkit doc check` and `devkit quality check`, with the line and the value in quotes ([document-media.md](../../docs/architecture/document-media.md#devkit-doc-check)).
- Leave an item closed by hand out of the runs a task waits for, so the task no longer stands as `checking`.
- Say which DevKit answers when `devkit quality`, `doc`, `doctor`, `verify`, `land` or `installable` runs as the older one of a project ([devkit-cli.md](../../docs/architecture/devkit-cli.md)).
- Answer a request the traffic switch took a moment before it handed over or stopped ([traffic-switch.md](../../docs/architecture/traffic-switch.md)).
- Update a node while its runs work and wait. `devkit update` waited until no process of the previous version was left and counted the runs that only stood in line, so a busy node refused with `node-update-previous-writers-alive` each time ([node-control-plane.md](../../docs/architecture/node-control-plane.md#runs-pass-the-switch)).
  - The version that is installed does the update, so a node gains this with the update after the one to 0.338.0.
- Name a file written into a new directory right after the directory was made. An observation of a worktree began to watch the directory a moment later and never told of the file ([node-control-plane.md](../../docs/architecture/node-control-plane.md)).
- Let a node read its own release history over StitchWire. A program that read every node was refused with `wire-service-denied` on the one it runs on, until the node named itself in `observationService.callers` ([node-control-plane.md](../../docs/architecture/node-control-plane.md)).
  - The installer and `node-service-declare` add the node to the declaration. The profile stays as it is, and one that names the node already declares it once.
- Open a record of the publication journal once in `readNodePublications`. A program that asked every three seconds decoded and checked the records of a day each time, 41 ms of a processor on a busy node and 3 ms now ([release-observation.md](../../docs/architecture/release-observation.md#publications-in-flight)).
- Ask the kernel alone whether a run holds its place in `readNodeQueue`. On macOS each holder started a `ps` at every reading, though its lock had already said that it lives.
- Verify an installed DevKit while another project installs from the same Bun cache. The new hard link moved the `ctime` of its files, and the check refused with `devkit-package-import-inventory-unavailable`, which now names its reason.
- Read the processes of a Mac from `libproc` when a run, a shard or a compiler place is weighed. Each of them started a `ps` once a second. A process of another account counts as a link of the tree without a memory of its own, unless root asks.
- Leave the registry of the run places alone when an attempt of a waiting run changes nobody in it, and let the reader of a node pass over its sources at most once a second. Each waiting run rewrote the registry every five seconds, and with 33 of them the reader took 14 % of a core.
- Measure the heavy work outside the queue in one window of six while a run works. Every run read all processes of the machine without a pause, which took 5 % of a core for a run that slept.
- Weigh a run, a shard and a compiler place on macOS by the footprint of its processes. macOS compresses memory, and a Swift build that held 9.4 GB was measured at 4.7, so the queue started it where it did not fit.
- Read the queue once a second without starting `sysctl` each time and without parsing deliveries nobody has written since ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md)). A window that followed the queue on a Mac started about a hundred commands in 90 seconds.
- Read the processes of a Mac once for everybody who asks at the same moment. The reader of a node started a `ps` for each of its services at once, and they raised the load the queue is held by.
- Pass over a folder beside the repository that the account may not read, instead of failing `devkit quality owner-leaks` and `quality check` with `EACCES` ([quality/README.md](./quality/README.md)).

## 0.337.0 — 2026-12-29

A stopped build of a compiled program left a file of about a hundred megabytes in the middle of a repository. The quality check now refuses every way to compile a program there, and the release history links each release to its page.

### ⚠️ Breaking changes

**Who must act:** Repositories that call `Bun.build({ compile })` or `bun build --compile` themselves, backlogs with open items that wait for the owner to look, viewers of document media, and programs that pass tasks of their own shape to `taskWaits` or write a `RunTime` by hand.

- Refuse a program compiled in the working directory of the process, with the new rule `program-compiled-in-place` of `devkit quality check` ([quality/README.md](./quality/README.md#where-a-program-is-compiled), [CONSUMER_BREAKING_CHANGES.md](./CONSUMER_BREAKING_CHANGES.md)).
  - It reads TypeScript, tests included, `scripts` of every `package.json`, and shell files.
  - `buildBunProgram` of `stitchkit/service-host` passes, and so does a command that runs in `node_modules` or `dist`. A temporary folder passes in a test only: a program compiled there names the home folder of its builder.
  - `// compiles-in: <reason>` explains another place.
  - The advice names `signal` and `timeoutMs`, with which `buildBunProgram` of StitchKit 0.154.0 stops a build.
- Refuse an open acceptance item or a wait that lasts until the owner has seen, tried or liked the result, as `owner-as-witness` of `devkit quality backlog` ([backlog-contract.md](../../docs/architecture/backlog-contract.md#the-owner-is-no-witness)).
  - `names` of `~/.config/devkit/owner.json` says what the owner is called.
- Answer `audio` beside `image` and `video` from `stitchdevkit/document-media`, and seven sound formats from `sniffMediaBytes` ([CONSUMER_BREAKING_CHANGES.md](./CONSUMER_BREAKING_CHANGES.md)).
- Ask `taskWaits` for the runs a task waits for: `TaskWaitSubject` requires `checkedBy`, and a wait may have the source `checked-by` ([CONSUMER_BREAKING_CHANGES.md](./CONSUMER_BREAKING_CHANGES.md)).
- Give `RunTime` six more fields, `waited` and `deliveries` among them: a literal of this type no longer compiles without them ([CONSUMER_BREAKING_CHANGES.md](./CONSUMER_BREAKING_CHANGES.md)).

### Added

- Write, take, put off, close, freeze and tick a task with one command, `devkit task`. The folder, `status`, dates and journal change together or not at all ([task-cards.md](../../docs/architecture/task-cards.md#moving-a-task)).
  - `done` is refused with every item that is open, whatever the repository asks of its tasks, and `take` with the session that already does the task. Both take `waiting-on` out of the header.
  - The signature comes from the session the command runs in. The session that took a task closes it without a second row.
- Tell a task that is being written from one that waits for a shared check, with `devkit task check` and the field `checked-by` ([task-cards.md](../../docs/architecture/task-cards.md#a-task-that-waits-for-a-run)).
  - The run writes its result into every task that waits for it. Green ticks the items and closes the task, red returns it, and a failed part of others changes nothing.
  - `taskWorkState` answers `writing`, `checking` or `returned`. `devkit task settle` reads runs that ended unseen.
- Say which closed tasks are not in an installed build: an installer passes what it installed to `devkit task delivered` ([task-cards.md](../../docs/architecture/task-cards.md#what-is-installed)).
  - A task without a `footprint` is judged by the files its text names by their whole path: `delivered` with `certain: false`.
  - What the files do not decide is `unknown`, never delivered. A file that others changed after the task was closed is `changed-since`, not a missing task.
- Record a delivery stage by stage with `devkit delivery start`, `end`, `stop` and `show`: waiting in line, build, first pass, repeats after red, install, and pauses in which nothing ran ([delivery-stages.md](../../docs/architecture/delivery-stages.md)).
  - The stages add up to the time of the delivery. They stand beside those of the earlier deliveries, with the stage that lost the most.
  - A run belongs to it by its label or by `devkit run --delivery <product>`. `--since` and `--at` record one that is over from the runs that are kept.
  - `devkit task delivered` ends the open delivery. A program reads them through `readNodeDeliveries()` of `stitchdevkit/release/run-observation`, or `--json`.
- Let the runs of a delivery go before those of others with `devkit delivery start <product> --first`: for a place, for a resource of `--needs` and among short runs ([delivery-stages.md](../../docs/architecture/delivery-stages.md#going-first)).
  - It is for runs that name the delivery with `--delivery`, and ends with it. A person's word stays above it.
  - A run of others that waited longer than the setting `delivery-wait-limit`, 20 minutes unless set, takes the next place before the delivery.
  - `devkit queue` says for which delivery a run goes first, and until when it may pass another.
- Say whom a delivery waited for in line: its own runs, or those of others by project, label and resource, as `waiting` of `node-deliveries/v1` ([delivery-stages.md](../../docs/architecture/delivery-stages.md#whom-it-waited-for)).
  - Each run keeps what it waited for as `waited` in the run history. What earlier versions kept is told as unknown.
- Keep a DEV stand answering while its code is edited, with `reload` of a stand role or `dev.reload` in `defineApp` ([dev-stands.md](../../docs/architecture/dev-stands.md#a-role-that-answers-while-its-code-is-edited)).
  - A new copy starts beside the one that serves, and gets the requests once it is ready. Saves that follow each other are one start.
  - Code that does not start leaves the earlier copy serving, with the error in the log of the role.
  - Two copies run for the time of a start: `memoryMb` has to hold both.
- Let a document carry sound: `mp3`, `m4a`, `aac`, `wav`, `flac`, `ogg` and `opus` pass `devkit doc check` and `devkit doc attach` ([document-media.md](../../docs/architecture/document-media.md)).
  - `documentMediaOf` answers `kind: 'audio'`, and `sniffMediaBytes` tells `m4a` from `mp4`.
- Check the names of live numbers in documents, `[4/14](live:task/shop/web/totals)`, and write them as words when a document is closed ([document-media.md](../../docs/architecture/document-media.md#live-numbers)).
  - `devkit doc check` and `devkit quality check` ask `stitchmux live check`, and say so when there is nobody to ask.
  - `devkit task done` and `devkit quality stamp --completed` write what each number is now and take its link away.
  - `document-check/v1` has a new field, `liveNumbers`: `DevkitDocOutputSchema` of an earlier DevKit refuses it.
- Limit the packages kept between local checks and release builds by size, 2 GiB unless the setting `release-install-cache-limit` says otherwise ([node-settings.md](../../docs/architecture/node-settings.md)).
- Show numbers in a document with the block `chart`: `line`, `columns`, `bars` or `parts` ([document-data-blocks.md](../../docs/architecture/document-data-blocks.md)).
  - A chart names its unit, what its numbers were read from and when, and says what a gap in the numbers means.
  - A tile of `metrics` may have a small `chart`; the block then names the `source` of its numbers.
  - `ChartSchema`, `MetricChartSchema` and `chartInstant` are exported from `stitchdevkit/quality/document-blocks`.
- Say in the passport what a project is: `about` holds one line of English up to 140 characters, a site and a documentation address ([passport.md](../../docs/architecture/passport.md#about--what-the-project-is-in-one-line)).
  - `describeProject` answers `about`, and `release`: the repository the project is released from and its declared visibility.
  - `devkit quality check` offers a passport without one the description of the project's vision. `devkit quality about` names both texts when GitHub says something else.
  - Update every reader of the passport catalog before adding the section: an older one refuses the passport.
- Read links to a moment of a video or a sound, `[0:05, the row blinks](take.mp4#t=5)`, with `documentMediaMoments` ([document-media.md](../../docs/architecture/document-media.md)).
  - `resolveDocumentMedia` gives the `time` of `#t=5`, `#t=5,8` and `#t=00:05`.
  - `devkit doc check` refuses a time nobody can read and a moment past the end of the file.
- Say when the code of a run was taken with `devkit run --sources-at`, and which of its counted steps failed with `--progress-failed` ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md#steps-of-one-long-program)).
  - A line may name its step with the group `(?<step>…)`: steps then end in any order, and one nobody declared joins the run.
- Say in the run history since when each label is kept, as `oldestStartedAt`, and with `olderMayBeDropped` whether earlier runs may be gone ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md#how-long-the-runs-of-a-label-take)).
  - `NodeRunHistorySchema` of an earlier DevKit refuses the new fields: update the machine that reads another one's `devkit run history --json` first.
- Name a run that used a shared resource without `--needs`, at its end and in `devkit run history`, with how long it was seen waiting while it held its place ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md#waiting-for-a-shared-resource-before-taking-a-place---needs)).
  - The node must name the lock files in the setting `resource-locks`. The record keeps it as `undeclaredResources`.
- Show in the line what a run is for and what it will do: `devkit queue` and `readNodeQueue()` have its tasks, and its `steps` from `--steps`, `--progress-steps` or `--plan` ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md#what-a-run-is-for-and-what-it-will-do)).
  - `--steps a,b` names the parts of a command that does not count them.
  - `--task` may stand several times: the first is `task`, the others are `moreTasks`, in the run history too.
- Say anew what a waiting run is for with `devkit queue describe --run <pid or id>`, when a request joins it. It keeps its place in the line and starts with what was said last.
  - `NodeQueueSnapshotSchema` of an earlier DevKit refuses the new fields: update the machine that reads another one's `devkit queue --json` first.
- Accept the permanent id of a session in `participants[].address`: `<machine>:<session>#<id>`, and a subagent as `<machine>:<session>#<id>/<worker>` ([backlog-contract.md](../../docs/architecture/backlog-contract.md)).
  - Two addresses with one id are one participant, whatever the names. Addresses without an id and `app/<thread>` are judged as before.
  - Adds `sessionIdOf` and `sessionKeyOf` to `stitchdevkit/quality/backlog` and `stitchdevkit/quality/backlog/browser`. `sessionNameOf` gives the name without the id.
  - An earlier DevKit refuses such an address: update a repository before its rows carry one.
- Show in `devkit run history --label <name>` how long each run stood in the line.
- Date and sign a draft that lies outside every project with one command ([quality/README.md](./quality/README.md)).
  - `devkit quality stamp` and its `--help` run in any directory, without a project that installed DevKit.
- Add `repository` and `releaseUrl` to the entries of the release history ([release-history.md](../../docs/architecture/release-history.md)).

### Changed

- Update `stitchkit` to 0.154.0 and `stitchkit-tui` to 0.6.5. A project that bundles `stitchdevkit/release` may stay on 0.153.0.
  - The step of a refused or failed command of `devkit settings`, `apps`, `node-epoch` and the node commands of `devkit` says why, in `reason`.
- Pass over every key a catalog reader does not know in somebody else's passport, at any depth ([passport.md](../../docs/architecture/passport.md#who-is-refused-by-a-declaration)). A new section no longer takes a repository out of the catalogs that are not updated yet.
  - It holds for `PassportCatalogSchema`, `parsePassportForCatalog` and `readPassportForCatalog`. The repository itself is refused as before.
  - An `about` or a `presentation` written wrong is read as absent by the same three, so a description that is too long no longer takes away the identity of a repository and the roots of its documents.
- Give `devkit quality check` a place in the line of the node, and one answer to all who ask while the same tree is checked ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md#one-quality-check-of-a-tree)). Five checks of one tree ran in three minutes beside a full suite.
- End a red `devkit quality backlog` with the number of findings of each kind. The kinds that matter stood among hundreds of lines of others.
- Open only the task a `devkit task` command names. In a backlog of 2,198 tasks `hold` took 1.0 s instead of 2.8 s.
- Write the dates too when `--created` or `--completed` stands beside `--participant` of `devkit quality stamp`. They were ignored there.
- Name everything a `--participant` command still owes in one refusal, `participant-command-incomplete`, with the whole command to run. Each missing part used to be refused alone.
  - A private row in a document no passport governs now needs its project, from `--project` or from the passport of the directory the command runs in.
- Ask a file for the text a lint rule is about before its pattern is matched against every node, in six shipped rules. A lint of 4,763 files took 30 s of CPU instead of 74 s, with the same findings.
  - `stitchkit-consumer-contract.grit` is written into the project: run `devkit quality plugins .devkit/plugins` after the update, or `devkit quality policy` refuses the copy as changed.
- Walk the syntax trees of `devkit quality check` and `scan` without intermediate lists. A scan of 4,599 files took 21 s of CPU instead of 38 s, with the same findings.
- List the imports of a file from what the parser has already recorded, and build the syntax tree only for a file that can hold an edge the record leaves out.

### Fixed

- Tell a used local-check cache from a free one on macOS, so `devkit local-check-cache-plan` and `local-check-cache-apply` clean it there ([release-engine.md](../../docs/architecture/release-engine.md)). Every entry was refused with `liveness-unmeasurable`.
  - A process of another account is judged by its command line. A process of this account that cannot be read still refuses.
  - A file the system keeps back even from its own account is asked of `/usr/sbin/lsof`.
  - A cache root reached through a link is now compared by its real path too, on Linux as well.
- Do not count an apply of `devkit local-check-cache-apply` that kept an entry as a use of it. The entry stayed for another 72 hours when no check had made its lock file before.
- List only what changed while `commands.generate` ran when `devkit release gate` refuses with `gate-generation-changed-tracked`. It printed the whole `git status` and blamed generation for edits somebody else made meanwhile.
- Count a run that outlasted the short place as a holder in `devkit queue` ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md)). The first line said `0 of 1 held` and the next run `starts in about 0.0 s` while that run kept it waiting.
- Judge the value in `devkit settings … --dry-run`: a value the change would refuse is refused, where the preview showed any value as fine.
- Do not stop a run because an installation inside it replaced a package by a link while the size of its scratch was measured ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md)). It ended with `run-scratch-ceiling-unverifiable`, far below its ceiling.
- Answer `--help` of every `devkit quality` operation with its usage. `quality check --help` ran the whole check.
- Tell a `devkit quality backlog` or `quality check` that ran and found something as done, with the number of findings, in the steps a terminal shows. It was told as a refused command.
- Keep the lock and the temporary copy of a document out of the changes Git shows. While DevKit wrote a task they lay beside it as new files, and `git add --all` could take them ([backlog-contract.md](../../docs/architecture/backlog-contract.md)).
  - No ignore rule is needed. DevKit 0.336 and this version wait for each other on one document.
- Accept a script or a test of the private repository itself as evidence of its tasks. `evidence-paths-exist` looked for it in the paired source checkout only and refused a file that was there ([backlog-contract.md](../../docs/architecture/backlog-contract.md)).
- Measure for 30 s more before a run is refused for memory no other run holds. A compiler outside the queue that took it for some seconds had the run refused, and the paused stands started for nothing ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md)).
- Leave a document with its owner when root stamps, signs or repairs it. It became a file of root.
- Read a number after `--run` of `devkit queue raise` and `lower` as a process id only. A short one could also name another run, whose id in the line began with the same digits.
- Keep every `--task` of `devkit run`. Of several only the last was kept, without a word.
- Read the project itself in the report about the next Biome profile when the project has no Biome configuration. Biome walked the directories around the installed DevKit instead, and failed on one it could not open.
- Include a new checkout in its own `describeProject()` answer when its neighbours were read moments before. For five seconds the answer named the project, but left out that checkout and its icon.
- Stop advising `bun install` for a project command that was run outside every project.
- Keep the lock of a waiting run, a named run and `devkit land` for as long as it is held. The garbage collector could close its file, and a run that was alive then read as gone and lost its place in the line.
- Read the Git facts of a linked worktree anew when its `.git` pointer or the shared `config` changes. Both lie outside the folder that was watched, so `devkit quality check` could go on with what it had read before.

## 0.336.0 — 2026-12-27

Document evidence, inline media, and structured data blocks were split across tools with old prefixes and stub checks, and external release waits had no live progress. DevKit now owns the full document layer under clean names and shows live job progress while waiting on external workflows.

### ⚠️ Breaking changes

**Who must act:** Document viewers and repositories using fenced data blocks, custom `rules.documentBlocks.schemas` modules, task evidence folders under `<docs>/evidence/`, or inline Markdown images under `<docs>/`.

- Remove the `base-` prefix from all eight built-in document data blocks and refuse legacy `base-*` fences with no fallback ([document-data-blocks.md](../../docs/architecture/document-data-blocks.md), [CONSUMER_BREAKING_CHANGES.md](./CONSUMER_BREAKING_CHANGES.md)).
  - Built-in block names in `stitchdevkit/quality/document-blocks` are now `callout`, `metrics`, `flow`, `timeline`, `graph`, `offers`, `benchmark`, and `bench`.
  - Removes `isBaseBlock` and refuses `base-*` names in `readDocumentBlock`, `checkDocumentBlocks`, `devkit quality doc-blocks`, and custom `rules.documentBlocks.schemas` modules.
- Validate `<docs>/evidence/<task>/evidence.json` against the full `EvidenceManifestSchema` version 3 contract in `devkit quality evidence` and `devkit quality check` ([task-evidence.md](../../docs/architecture/task-evidence.md)).
  - Verifies every referenced `shots[].file` exists as a regular file, fits within its `EVIDENCE_MEDIA` byte ceiling, and matches its extension's leading byte signature.
- Run the new `document media` step automatically during `devkit quality check` ([document-media.md](../../docs/architecture/document-media.md)).
  - Enforces `<docs>` path containment, regular non-symlink files, byte ceilings, leading byte signatures, and unified SVG refusal across Markdown documents.
- Projects bundling `stitchdevkit/release` require `stitchkit` 0.153.0 or later ([CONSUMER_BREAKING_CHANGES.md](./CONSUMER_BREAKING_CHANGES.md)).

### Added

- Export the browser-safe Task Evidence v3 contract at `stitchdevkit/evidence` ([task-evidence.md](../../docs/architecture/task-evidence.md)).
  - Exports `EVIDENCE_DIR`, `EVIDENCE_MANIFEST`, `EVIDENCE_VERSION`, `EVIDENCE_MEDIA`, strict Zod schemas, `evidenceDirOf`, `evidenceShape`, `evidenceFiles`, `evidenceMatchText`, `evidenceProves`, `evidenceManifestProblems`, `mediaBytesMatch`, and `sniffMediaBytes`.
- Export the browser-safe inline document media contract at `stitchdevkit/document-media` with unified SVG refusal ([document-media.md](../../docs/architecture/document-media.md)).
  - Exports `DOCUMENT_ASSETS_DIR`, `DOCUMENT_MEDIA_EXTENSIONS`, `resolveDocumentMedia`, `documentMediaMentions`, `documentMediaState`, `DocumentMediaQuerySchema`, and shared byte-signature checks.
- Add `devkit doc check` and `devkit doc attach` CLI commands ([document-media.md](../../docs/architecture/document-media.md), [devkit-cli.md](../../docs/architecture/devkit-cli.md)).
  - `devkit doc check` validates document data blocks, inline media, and local relative Markdown links in one pass; `devkit doc attach` copies verified media into `<docs>/assets/<doc>/` with `--compare` and SHA-256 reuse.
- Publish live `kind: 'wait'` progress to `run-progress/.waits/` from `watchWorkflowRun` and external release waits without holding a queue place, and display active waits in `devkit queue` ([release-library.md](../../docs/architecture/release-library.md), [shared-run-admission.md](../../docs/architecture/shared-run-admission.md)).
- Export `readCiRun` from `stitchdevkit/release/run-observation` and browser-safe CI run schemas from `stitchdevkit/release/contracts` ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md#waiting-without-holding-a-place)).
  - Reads and caches live or historical GitHub Actions runs by `runId` (`15 s` active / `24 h` completed), correlates optional `releaseId`, exposes additive-tolerant `CiRunSummarySchema` and `NodeCiRunSnapshotSchema` for browser clients, and falls back to active `kind: 'wait'` progress or `unavailable` without fabricated zeroes.
- Carry checkout working directory `cwd` across publication, queue, run-history, and release-history observations ([release-observation.md](../../docs/architecture/release-observation.md#publications-in-flight), [shared-run-admission.md](../../docs/architecture/shared-run-admission.md#what-a-run-says-about-itself), [release-history.md](../../docs/architecture/release-history.md#what-a-record-holds)).
  - Propagates `cwd` from `conductPublication` (`repositoryRoot` or `process.cwd()`), `runLibraryRelease`, and `publication-observe --cwd` into `NodePublication`, `PublicationRun`, and `NodeReleaseSummary`.
  - Stores holder and waiter `cwd` in sibling `run-places/cwd-<id>.json` (`run-cwd/v1`) sidecars without modifying strict `run-admissions/v2` or `run-queue/v1` files, and persists `StartedRun.cwd` in `RunTimeSchema` (`readNodeRunHistory`).
- Add the opt-in `rules.aiProviders` physical AI provider boundary gate across `devkit quality connect`, `policy`, and `check` ([quality-adoption.md](../../docs/architecture/quality-adoption.md#ai-provider-boundary-rulesaiproviders)).
  - Exports `AiProvidersPolicySchema` and `AiProvidersPolicy` from `stitchdevkit/quality/passport`, blocks direct vendor SDK / provider-leaf imports and `require()`, raw provider HTTP API endpoints, and targeted model-name capability sniffing outside declared `gatewayPaths`.
  - Supports `allowDirectInTests` (including `*.test-support.*` and `*.fixture.*` helpers while composing cleanly with `boundaries.restrictedImports` test globs) and automatically exempts `rules.scan.outside` paths without weakening product code.
- Auto-discover and merge external `private-names.txt` dictionaries in `devkit quality check` and `devkit quality owner-leaks` ([quality/README.md](./quality/README.md#owner-leaks-and-private-names)).
  - Combines `$XDG_CONFIG_HOME/devkit/private-names.txt` (`$HOME/.config/devkit/private-names.txt`) with the paired `own-private` workspace dictionary (`rules.privateNames` or `.devkit/private-names.txt`), refuses `rules.privateNames` in public/client passports, and reports explicitly when no dictionary is present on clean CI hosts.
  - Supports `allow:<path-or-glob>` directives, masks declared `repositoryId` / `originRepositoryId` metadata lines in `.passport.json` and `package.json`, and emits synthetic-replacement guidance on every finding without disclosing dictionary contents on clean runs.
- Add bounded TTL and negative caching with explicit `invalidateProjectCache` to `stitchdevkit/project` (`createProjectReader` and `describeProject`) to eliminate repeated `statSync` bursts in resident readers.

### Changed

- Update runtime and workspace dependencies to `stitchkit` (`0.153.0`), `stitchkit-tui` (`0.6.4`), and `@stitchwire/client` (`0.40.0`).

### Fixed

- Snapshot draining target state when `traffic-switch` swaps away from a target so requests finishing before `settle` starts remain counted in `DrainOutcome.Completed`.
- Stop a lingering active or activating standby unit before starting the new candidate in `systemd-switch-overlap` so an interrupted prior release cannot turn `systemctl start` into a no-op and fail binding readback.
- Stage parked dev-stand directories outside the Git working tree using descriptor-anchored, same-mount moves so `git status` stays clean throughout parking while retaining legacy `.devkit-parking-*` cleanup ([dev-stands.md](../../docs/architecture/dev-stands.md)).
- Detach cached task-card header strings from full Markdown buffers via `structuredClone` so resident readers do not retain whole task files through `JSSlicedString` slices.
- Unpack and verify every Mach-O binary and `.app` bundle inside macOS `.tar.gz`/`.tgz` release archives in `requireNotarized` and `publishInstallableRelease`, failing closed when an archive contains no verifiable macOS targets ([installable-release.md](../../docs/architecture/installable-release.md)).

## 0.334.1 — 2026-12-27

Older releases failed to start when a project had a database check, upgrades could break Prisma pairs or overwrite formatting, and deploy checks repeated work. Releases now start cleanly, upgrades preserve formatting and lockstep pairs, and verified source checks carry over into deploy.

### Fixed

- Allow historical generations without `DEVKIT_RELEASE_GATE_HANDOFF_DIR` to activate cleanly during upgrades and rollbacks of projects declaring `reads: ['database']` gates.
- Keep `prisma` and `@prisma/client` on the same major line during `devkit deps upgrade` and add an upgrade hint when Prisma 8 rejects removed v7 commands.
- Preserve compact manifest formatting in `devkit deps upgrade`, recognize declared vendored archives and local paths, synchronize Biome's `$schema` version atomically with `@biomejs/biome`, and run `bun install` automatically in `devkit vendored --update` (with `--no-install` opt-out).
- Record clean-tree source-gate proofs from `devkit release gate` so subsequent deploys reuse them without re-running source gates, and exclude `STITCHKIT_STEPS` and Bun invocation variables from source-gate environment digests.
- Pass the `devkit` command into shared run admission from release runner invocations, omit stale ETAs and mark `(past usual)` when a queue holder exceeds its median duration, and label workspace cleanup as `build-workspace-cleanup` in build timing summaries.
- Report SSH transport failures (exit 255) in node queries as connectivity or authentication errors instead of suggesting `devkit update`, and omit that hint on structured node refusals.
- Verify built-in suite task requirements in `devkit quality declared-requirements` for canonical passports with no extra `rules.requiredFields`, removing the spurious warning after `devkit quality backlog --write`.

### Changed

- Update bundled and workspace dependencies to latest releases and adapt to Bun 1.5 and TypeScript 7.1.
  - Bump `@stitchwire/client` (`0.39.0`), `oxc-parser` (`0.164.0`), `@modelcontextprotocol/client` (`2.6.0`), `stitchkit-tui` (`0.6.3`), `typescript` (`7.1.2`), `@types/bun` (`1.5.0`), `next` (`16.5.3`), and `playwright` (`1.66.1`).
  - Support Bun 1.5 `aot-source` and `declaration` bundle output kinds and TypeScript 7.1 stable `typescript/ast` and `typescript/async` entrypoints.

## 0.334.0 — 2026-12-27

Shows every development process on macOS under the name of its job, not as one more Bun or Node.

### ⚠️ Breaking changes

**Who must act:** Every project with a backlog, projects on macOS that recognize Bun or Node by `process.execPath`, readers of `readNodeRunProgress` or release records, hosts running released systemd services, callers of `node-policy`, projects running `devkit quality check`, products sealing with `devkit installable seal`, and callers of DevKit's `install.sh`.

- Every open task (`inbox`, `planned`, `in-progress`, `outbox`) requires `title` and `description` (up to 250 chars, plain words) and refuses `impact`, `because`, `now` and `future` ([backlog-contract.md](../../docs/architecture/backlog-contract.md#what-every-task-carries)).
- Every open task requires `created` and `updated` with hour and offset, and `participants`, without passport declarations.
- A passport repeating a suite rule in `rules.requiredFields` or `rules.headerFields` is refused: run `devkit quality backlog --write` or update with `--align`.
- `darwinEmbeddedNativePackaging` (`stitchdevkit/darwin-native-packaging`) is removed: compile with `buildBunProgram` of `stitchkit/service-host`.
- `processAlive` (`stitchdevkit/release/desktop-dev`) is removed: use `isProcessRunning` of `stitchkit/process`.
- `ConsumerPassportMigration.removed` is a list of removed entries rather than one string.
- Release summaries allow 300 characters (up from 160); update readers of release records first.
- In `devkit dev`, `devkit process` and `devkit run`, `process.execPath` carries the job name; check `process.versions.bun` instead.
- `readNodeQueue` adds `raises`, `shortPlaces`, per-waiter `waitId`/`short`/`expectedWaitMs`/`earlierDevkit`, and per-holder/waiter `raised`/`usualMs`/`outOfTurn`/`shortPlace`.
- `readNodeRunProgress` adds run kind `wait` and status `expired`.
- `devkit quality check` refuses undeclared TypeScript folders, two Bun 1.5 await patterns, and hand-written program folders.
  - Declare TypeScript folders in `rules.scan.roots` or `rules.scan.outside` ([quality-adoption.md](../../docs/architecture/quality-adoption.md#every-folder-with-source-is-declared)).
  - Fix `forgotten-assertion-await` and `endless-top-level-await` ([quality/README.md](./quality/README.md#awaits-that-bun-15-needs)), and take paths from `programFolders` of `stitchkit/program` ([quality/README.md](./quality/README.md#the-folders-of-a-program)).
- `devkit installable seal` refuses an unsigned release unless `--unsigned` is passed.
- DevKit's `install.sh` installs one command for one user and removes `--prefix`, `--bin-dir`, `--uninstall`, `--root-pubkey`, `--repo`, `--no-install-deps`, `--bootstrap-host-apps`, `contrib/install.sh` and Bun in `manifest.json` `requires` ([installable-release.md](../../docs/architecture/installable-release.md#devkit-itself)).
  - Use `devkit apps-install` for node setup; delete legacy `~/.local/share/stitchdevkit/package` and `.install-state` manually.
- `node-dev-stand status` leaves `reclaimableBytes` at `null` unless `--sizes` is passed ([dev-stands.md](../../docs/architecture/dev-stands.md#node-interfaces)).
- A `defineApp` project without `release` in `package.json` and without `CHANGELOG.md` now releases by commit; `publication.status` adds `no-remote`; `devkit dev ports --json` returns `ports: null` when host ports are unread.
- Machine settings move into one `settings.json` managed by `devkit settings`, and `node-policy` is removed ([node-settings.md](../../docs/architecture/node-settings.md)).
  - Settings live in `/etc/stitchdevkit` on Linux and `~/.config/stitchdevkit` on macOS; replace `node-policy write` with `devkit settings <name> <value> --why "<reason>"`.
  - Linux no longer reads per-account queue policy files; `orderRunWaiters` is removed in favor of `readRunWaiters`.
- Projects bundling `stitchdevkit/release` require `stitchkit` 0.152.0 or later.
- Released Linux systemd units launch Bun/Node via a named link (`ExecStart=@"…/process-names/<service>" "<runtime>" …`): update machines before releasing projects.
- `devkit apps` header drops host memory, load and disk metrics in favor of monitoring, keeping process CPU/memory and the run queue.

### Added

- Permanent per-node release history (`devkit release-history`, `show`, `accept`, StitchWire `node-release-history-read`, `readReleaseHistoryPage`, `readNodeReleases`/`readNodeRelease`, and `devkit apps` releases view; [release-history.md](../../docs/architecture/release-history.md)).
- Parse any nginx access-log `log_format` with `nginxLineReader(format)` from `stitchdevkit/release/read-only` ([node-contract.md](../../docs/architecture/node-contract.md)).
- Node-issued TLS addresses in `devkit setup` (`tls: { owner: 'node-issued' }` and `devkit settings site-zones`; [small-apps.md](../../docs/architecture/small-apps.md#the-address)).
- Sharded test runs (`devkit run --shards auto --alone <file> --max-shards <N>`) with combined `bun test` summary and automatic descendant cleanup on `SIGKILL` ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md)).
- `STITCHKIT_STEPS=<file>` structured start/end step reporting for `devkit` commands ([devkit-cli.md](../../docs/architecture/devkit-cli.md)), `build`/`problem` fields in `devkit status --brief --json`, and automatic `~/.config/stitchmux/programs/devkit.json` registration on install/update ([node-update.md](../../docs/architecture/node-update.md)).
- Exclusive shared resource locking with `devkit run --needs <resource>` and `devkit settings resource-locks` without holding a queue place while waiting ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md#waiting-for-a-shared-resource-before-taking-a-place---needs)).
- Revision-bound database-gate to activation handoff via `DEVKIT_RELEASE_GATE_HANDOFF_DIR` and `releaseGateHandoffDir()` ([release-engine.md](../../docs/architecture/release-engine.md#database-gate-to-activation-handoff)).
  - Exported from `stitchdevkit/runtime` and `stitchdevkit/release`; exposes `<runtimeRoot>/candidate-handoff/<sha>` read-only under `ProtectSystem=strict` while isolating `candidate-state/<sha>`.
- Release repositories without `origin` over SSH, transitive StitchKit preview pinning and plugin refresh in `devkit preview add|retire` ([dev-delivery.md](../../docs/architecture/dev-delivery.md#layout-pinning-and-single-copy-guarantee)), and passport document-block view verification via `devkit quality doc-views` ([document-data-blocks.md](../../docs/architecture/document-data-blocks.md#programs-that-show-documents)).
- Fast short-run queue lanes (measured memory on Linux/macOS, `devkit settings short-places`, `devkit queue raise --for --reason --source`, `devkit run --out-of-turn`, `--kind wait --deadline`, queue ETA, and machine-owned queue rules; [shared-run-admission.md](../../docs/architecture/shared-run-admission.md#short-runs-do-not-wait-for-long-ones)).
- Small-app releases (`defineApp`, `staticSite()`, `migrate: sqlite()`, `devkit sqlite migrate|prepare|copy|check`, `--local` releases, automatic system accounts, `PUBLIC_URL`/`<ROLE>_URL`/`<ROLE>_PUBLIC_URL`; [small-apps.md](../../docs/architecture/small-apps.md)).
- `devkit dev remove <role...>` / `--profile`, host-first port precedence on Linux, port-conflict refusal and readiness verification in `devkit dev up|restart`, and named processes on Linux and macOS (`processName`, `devkit doctor --processes`; [dev-stands.md](../../docs/architecture/dev-stands.md#devkit-dev-cli-and-introspection), [quick-run.md](../../docs/architecture/quick-run.md#the-name-a-process-is-shown-under-on-macos), [release-engine.md](../../docs/architecture/release-engine.md#the-name-of-a-service-in-ps)).
- Unified machine configuration with `devkit settings` and pre-write validation ([node-settings.md](../../docs/architecture/node-settings.md)).
- Shared product installer, signing, notarization, license collection, and publishing (`devkit installable seal|notarize|publish|new-key|identity|prove`, [installable-release.md](../../docs/architecture/installable-release.md#describe-the-installer), [publication.md](../../docs/architecture/publication.md)).
  - Supports single-file self-contained `devkit`, per-OS `darwin`/`linux` commands, offline `--previous` return, `data` pause/rollback, `readBunLicense`, `refuseBuildPath`, `releaseLicenses` (with Rust/tar), private-repo `gh` downloads, `tagPrefix`, and bounded tree-build retention.
- Reuse green source-gate evidence across `devkit deploy` calendar-version commits unless gates declare `reads: ['version']` ([release-acceleration.md](../../docs/architecture/release-acceleration.md#critical-path)).

### Fixed

- Emit `release.failed` (instead of `release.transition`) in `node-events-read`, support custom nginx JSON `log_format` in `node-route-logs-read`, tolerate unknown fields from newer StitchWire nodes, and anchor `node-target-log-read` `from`/`from: 'head'` at the requested start ([node-contract.md](../../docs/architecture/node-contract.md)).
- Run `devkit verify` outside a project directory, remove legacy `~/.local/bin/devkit` on node install/update, wait up to 90 s for post-update node reads, and preserve older `devkit` builds while runs still use them ([node-update.md](../../docs/architecture/node-update.md)).
- Wait for nginx config reload before probing new site addresses and fix `devkit setup` SSH and `--json` reliability.
  - Fix `devkit quality check` command spelling in help/docs, support `devkit setup --env-file` and new-node prep over SSH, keep `--json` stdout clean, report unreadable `.passport.json` in `app-site-unplaced`, queue `devkit setup`, and end no-op repeats cleanly.
- Refine terminal lint rules, test-only change detection, and legacy passport tolerance.
  - Limit `no-native-inline-style` to HTML/SVG and skip `@opentui/*` with `no-raw-ui-primitives` ([quality-adoption.md](../../docs/architecture/quality-adoption.md#what-no-native-inline-style-catches)), ignore test-only edits in `changedPathsSince` ([artifact-channel.md](../../docs/architecture/artifact-channel.md#shipping-source-detection)), report typecheck scripts accurately, and allow stamping on legacy passports.
- Fix process lifecycle, `devkit preview`, and stand port handling.
  - Release exited/zombie processes immediately, keep Bun debuggers out of `stitchmux whois`, handle fixture `bun.lock` files safely in `devkit preview`, let `--env`/`--port` win over `--env-file` on Linux ([quick-run.md](../../docs/architecture/quick-run.md)), write only selected stand role jobs, and avoid ephemeral-port collisions.
- Fix release durability, Debian 12 journals, and node-root isolation.
  - Prune restore points by creation order, fix systemd 252 journal cursor loss, report failed `--local` stage/reason, emit one `STITCHKIT_STEPS` entry per command, allow retiring the last site, distinguish `rollback-cleanup-incomplete`, check `acl` before activation, grant service accounts access to node-owned files, and respect `DEVKIT_NODE_ROOT`.
- Fix queue accounting, disk reclamation, macOS ports/names, and log search.
  - Stop double-counting active run memory, avoid duplicate refusal codes, read macOS queue priorities from the written folder, reclaim `.next/dev` and build caches by mtime before `free-disk` refusals ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md#a-full-disk-refuses-the-run-and-build-directories-have-a-quota)), skip `node_modules` walks in `node-dev-stand status`, support `occupant-transition --permanent` and port cleanup on macOS, return empty log searches cleanly, stop Vite/desktop apps under load, show 15+ char macOS job names, fix bare-Mac signature checks, and make `scripts/epoch-probe.ts` a module.
- Preserve `ctime` of a returned single-file binary after `settle` in shared `install.sh` and query the failed newer build when the earlier version lacks `status --brief --json`.
- Keep SQLite temporary B-trees in memory and index `(node, changed)` so large `node-release-history-read` pages with `after` succeed over read-only service sockets.

## 0.333.0 — 2026-12-25

Says who started every run and what it spent, lists every project of a machine through one function, and starts on a clean Mac.

### ⚠️ Breaking changes

**Who must act:** Programs that read `readNodeRunHistory` of 0.332.0, and products that prove their installer with `devkit installable prove`.

- `RunTime.status` has a third value, `aborted`: handle it where the runs of `readNodeRunHistory` are read.
- `runLibraryRelease` calls `run` with a second argument, the environment of the stage: lay it over the environment of the command to have `releaseId` on its runs.
- `devkit installable prove` has one more check, `bare-terminal`: the installed command must start with nothing but `HOME` and the programs of the system ([installable-release.md](../../docs/architecture/installable-release.md#prove-the-installer)).

### Added

- Read who started a run and what it took with `readNodeRunHistory`: the agent, the task, the wait for a place, CPU time, memory and the start of every step ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md#how-long-the-runs-of-a-label-take)).
  - `parentId` and `releaseId` tie a release, its gate and the builds inside it together.
  - `revision.tree` is the same for the same code, so a run repeated without an edit is seen.
  - What was not measured is `null` and never zero. macOS gives CPU time and no memory.
- Keep a run that was stopped or killed as `aborted`, with what it spent and the step it was cut at.
- Read the runs of a period with `since` and `until`.
- Show in `devkit run history --label <name>` who started each run.
- Show the steps of one long program, a render or an upload, by its own lines: `devkit run --progress-match <regexp> --progress-total <n> -- <command>` ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md#steps-of-one-long-program)).
  - `--progress-steps a,b,c` names the steps in place of a total.
  - A program that exits 0 before it reached the total has failed, and the run exits 1.
- List every project of a machine with `describeMachineProjects()` of `stitchdevkit/project`, or `devkit projects [--json]`: each once, its working half among its checkouts ([passport.md](../../docs/architecture/passport.md#from-a-machine-to-all-its-projects)).
  - `devkit projects folder <directory>` names the folder of the repositories once for every tool of the machine. Without a name it is derived.

### Fixed

- Start `devkit` in a terminal without Bun on `PATH`: the installed command names the Bun of the installer by its path ([publication.md](../../docs/architecture/publication.md)).
  - A machine installed with 0.332.0 or earlier gets it with the next `install.sh`.
- Keep the name of the session on every run with steps. The file that holds it could be swept away while the run went on; now it stays, and `devkit run` writes it again when it is gone.
  - `actor: { kind: 'unknown' }` says that nobody could be named; a run without `actor` has lost it.
- Follow a release on a loaded machine: a reader that met its state file replaced three times in a row stopped with `launcher file was replaced during read`.
- Read a service that has just started as its own program: for a moment systemd's executor was taken for it on a loaded machine.
- End the processes of a desktop dev stack whose start failed: they were asked once and forgotten, and on a loaded machine one could live on without a record.
- Find a Bun in `~/.bun/bin` during the installation when `PATH` does not have the folder.
- Say in the `warnings` of the installer when the folder of the command is not on `PATH`.

## 0.332.0 — 2026-12-24

Keeps how long every run and its steps took, says when one was slower than usual, and removes old releases beside one it cannot judge.

### Added

- Show the last runs of a label with `devkit run history --label <name>`: their time, outcome, longest steps and the usual time ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md#how-long-the-runs-of-a-label-take)).
  - Without `--label` it lists every label of the project; `--json` gives the runs with all their steps.
  - Runs are kept for 90 days, at most two thousand for a label. Runs that ended before this version are not in it.
- End every `devkit run` and gate with one line: how long it took, how long it usually takes, and which steps were slower.
- Read the same history in a program with `readNodeRunHistory` of `stitchdevkit/release/run-observation`.

### Fixed

- Remove old releases beside one the cleanup cannot judge. One release with a receipt of an earlier DevKit stopped the whole cleanup, and a node kept eight generations where two were declared ([release-engine.md](../../docs/architecture/release-engine.md)).
  - A receipt is asked only whose it is. What still cannot be judged is named with its path and the reason.
  - A deploy says when more releases stand on the node than are to be kept, and what the last cleanup met.
  - The cleanup of a deployment runs the DevKit of the project: update it there, then run `release gc --schedule` or the next release.
- Update a project that holds `bun` as a dependency: `devkit consumer-update` set `node_modules` aside and then started the Bun in it.
  - The first update from 0.331.0 or earlier still runs the earlier code there: start it with another Bun first on `PATH`.
  - A program that could not be started is named with the step of the update (`consumer-update-step-not-started`).
- Spare a silent Vite that gets almost no processor on a loaded machine while it stands in the run queue. `startViteSupervisor` restarted it below a share that the load decided ([desktop-dev-supervisor.md](../../docs/architecture/desktop-dev-supervisor.md#dev-server-supervision-and-stale-module-detection)).
- Give the run place back as soon as the command of `devkit run` ends. It was held about three seconds longer while heavy work outside the queue was measured.

## 0.331.0 — 2026-12-24

Reads the tasks of a backlog as cards through one function, takes StitchKit 0.151.0, and names what an upgrade leaves behind.

### Added

- Read a task as a card: `readTaskCard` of `stitchdevkit/quality/backlog/browser` turns its text and path into every field, its progress and what could not be read ([task-cards.md](../../docs/architecture/task-cards.md)).
  - A damaged header gives a card with the damage and its line, and the fields around it stay readable.
- Add `createTaskCardReader` of `stitchdevkit/quality/backlog`: the cards of a repository by its folder, with a choice of stages. A second pass over unchanged tasks opens none of them.
- Name who does a task with `taskExecutor`, and what still holds it with `taskWaits`: a wait holds, is released or is unknown.
- Name in `devkit deps upgrade` each direct dependency that another direct dependency brings a second time in a different version ([devkit-deps.md](../../docs/architecture/devkit-deps.md#atomic-multi-root-apply-bun-outdated-verification-and-rollback)).
  - The line says which package asks for the other version; `--json` has it as `secondCopies`. The exit code stays as it was.

### Fixed

- Name each running job of `devkit process` and `devkit dev` whose bundle an installation replaced: macOS finds no responsible program for it until it is restarted ([node-update.md](../../docs/architecture/node-update.md#the-signed-bundle)).
- Show such a job as `EARLIER-DEFINITION` in `devkit dev status` and `devkit process status`; `up` and `restart` start it from the bundle in place.
- Leave a silent Vite alone while it waits for a processor on a loaded machine: `startViteSupervisor` judges its share against what the machine can give, and an unread share is no longer a reason to restart ([desktop-dev-supervisor.md](../../docs/architecture/desktop-dev-supervisor.md#dev-server-supervision-and-stale-module-detection)).
- Take StitchKit 0.151.0, so a project on 0.151.0 holds one copy of it.
- Count a task toward `maxInProgressPerAddress` only by its newest `implemented` or `led` row: a newer row without an address no longer leaves the task with the session before it.

## 0.330.0 — 2026-12-24

Takes StitchDevKit out of the list of apps on a Mac, and names the builds that run there outside the queue.

### ⚠️ Breaking changes

**Who must act:** Programs that spell the path of `StitchDevKit.app`, strict parsers of `apps doctor --json`, and products that keep the app of a service in an Applications folder.

- The signed bundle moved from `~/Applications/StitchDevKit.app` to `~/.local/libexec/StitchDevKit Service.app`. An installation moves every development job with it, or puts them all back; read the path from `hostAppsPlatformPaths` ([node-update.md](../../docs/architecture/node-update.md#moving-out-of-applications)).
- An entry of `outsideQueue` in `apps doctor --json` has `project`, `directory` and `build`, its `cgroup` is `null` on a node without cgroups, and `not-declared` says what is `missing` ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md#heavy-work-outside-the-queue-is-seen-and-refused)).
- `devkit quality check` refuses a `<Name> Service.app` in `/Applications` or `~/Applications` (`service-app-in-applications`); keep it in `~/.local/libexec`, or say why the place is named with `// service-app-place: <reason>` ([quality/README.md](./quality/README.md#the-app-of-a-background-service)).

### Added

- Name builds and test runs outside the queue on macOS, with their project, PID and command, once `outside-queue.json` lies beside `run-queue-policy.json` ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md#heavy-work-outside-the-queue-is-seen-and-refused)).
- Judge and install `outside-queue.json` with `devkit node-policy`.

### Changed

- Give the service app the approved icon, and a build from a working tree the one marked DEV ([node-update.md](../../docs/architecture/node-update.md#the-signed-bundle)).
- Say in the README that `programStitchkitProvider` belongs in each `Bun.build` whose program imports DevKit: in the outer build alone it changes nothing ([README.md](./README.md#bundling-a-program-that-imports-devkit)).

### Fixed

- Start a stand's role from its unit or plist as it is now: a role whose file was rewritten while another role was restarted kept its earlier definition, and `devkit dev status` said `in-sync`. `up` and `restart` load the new one, and `status` marks a role that runs an earlier one ([dev-stands.md](../../docs/architecture/dev-stands.md#a-file-that-is-in-place-and-not-in-effect)).
- Leave a role that `devkit dev down --persist` turned off at login turned off when its plist is rewritten.
- Load the plist again in `devkit process restart` after `devkit process update --no-restart` on macOS.
- Keep a run alive when the work outside the queue cannot be measured; `devkit run` says why it was not.
- Wait longer for the resident reader while the machine is overloaded: `apps doctor` gives it 30 seconds, other reads scale their 2 seconds with the load.
- Show and write the queue's files with `devkit node-policy` where the active queue policy lies, also in the account's state directory on macOS.

## 0.329.0 — 2026-12-23

Drops three lint rules that refused correct code, reads internal package names and long changelogs, and moves to StitchKit 0.150.0.

### ⚠️ Breaking changes

**Who must act:** Repositories on the strict profile that hold `'${name}'` in ordinary quotes where `name` is a value of the file, or that carry `biome-ignore` comments for the three rules below.

- `devkit quality check` refuses a placeholder of a visible name in an ordinary string (`forgotten-backticks`); write it in backticks, or say whose placeholder it is with `// not-a-template: <reason>` ([quality/README.md](./quality/README.md#forgotten-backticks)).

### Changed

- Turn off `noTemplateCurlyInString`, `useDomNodeTextContent` and `noNoninteractiveTabindex` in the strict profile: a shell command, a reading of the visible text and a scrollable region reached by the keyboard are correct code ([quality/README.md](./quality/README.md#assertions-and-as-const)).
- Upgrade the bundled `stitchkit` dependency to `0.150.0` (and the `stitchkit-tui` dev dependency to `0.6.1`).
- Show in the README how a project on another StitchKit bundles a program that imports DevKit, without `overrides` ([README.md](./README.md#bundling-a-program-that-imports-devkit)).

### Fixed

- Accept an import of `#name` that the `imports` field of the nearest `package.json` declares, and ask that a package it leads to is declared too ([quality-adoption.md](../../docs/architecture/quality-adoption.md)).
- Read a changelog of up to 64 MiB in `devkit quality check`; one over 1 MiB stopped the check.
- Say why a bounded file is refused: its size and the limit, that it is empty, or how many hard links it has.

## 0.328.0 — 2026-12-23

Refuses a check that no lint rule took part in, connects the lint rules by one command, and lets honest narrowing pass.

### ⚠️ Breaking changes

**Who must act:** Repositories that run `devkit quality check` without `rules.biomeProfile` in `.passport.json`, call `loadOnDemand` without a reason, or put a declared type over `JSON.parse` or `response.json()`.

- `devkit quality check` refuses a repository that declares no profile; run `devkit quality connect`, or give the reason in `rules.noBiomeProfile` ([quality/README.md](./quality/README.md#connecting-a-profile)).
- `loadOnDemand(() => import(…))` in product code and scripts needs `// load-on-demand: <reason>`, on the call or once above the function or table that holds it ([quality/README.md](./quality/README.md#loading-a-module-late)).
- `const x: T = JSON.parse(…)` and `const x: T = await response.json()` are refused in product code and scripts; declare the value `unknown` and read it through a schema ([quality/README.md](./quality/README.md#assertions-and-as-const)).

### Added

- Add `devkit quality connect [core|strict]`: it declares the profile and brings `biome.json` to it, keeping what the project wrote, and adds the rules of a new version when run again.
- Name every step `devkit quality check` passed over, with the reason.
- Add `productName` to the answer of `describeProject()`: the name a checkout of the project declares in `identity.productName`, absent when none does ([passport.md](../../docs/architecture/passport.md#from-a-directory-to-its-project-and-face)).
- Add `rules.documentBlocks.schemas` to `.passport.json`: the module with the schemas of a repository's own `base-*` document blocks ([document-data-blocks.md](../../docs/architecture/document-data-blocks.md)).
- Add a `code-rules` line to `devkit doctor`: the declared profile, the reason for having none, or that nothing was said.

### Changed

- Keep the exact type of a literal under `biome check --write`: `'read'` and `1` become `as const` (`useAsConstAssertion`), and the fix of `noInferrableTypes`, which turned `const accepted: true = true` into a `boolean` field, asks for `--unsafe`.
- Look for React hooks only where the nearest `package.json` depends on React (strict profile): a method named `usePolicy` in server code is no hook.
- Let `as const` pass `no-type-assertions`: it narrows a literal and promises nothing the compiler does not check.

### Fixed

- Catch an installer that removes the old command before it puts the new one: `devkit installable prove` stops an update the moment the command is gone, where it used to stop at fixed times and could miss the gap ([installable-release.md](../../docs/architecture/installable-release.md)).
- Count an import of `./store` as a use of `store.ios.ts`, `.android`, `.native` and `.web` beside it in a workspace with React Native or Expo, and a module a tool's `*.config.*` names by its path as used (`unused-export`).
- Count a package read by its path (`node_modules/<package>/…`) as used in `devkit quality unused-deps`.
- Leave a project's own lint rules alone in `devkit quality plugins`: when one was listed first, its directory was taken for the one the package writes, and other rules in it were deleted.

## 0.327.1 — 2026-12-23

Gives StitchDevKit.app on macOS the project's own icon and stops killing its service on installation.

### Fixed

- Show the green toolbox of the project as the icon of `StitchDevKit.app` in the macOS settings, in place of a drawn `>_` ([node-update.md](../../docs/architecture/node-update.md#the-signed-bundle)).
  - The next `devkit update` on a Mac replaces the app under the same identifier and signature, so the permissions given to it stay.
- Leave a later `StitchDevKit.app` in place when a project on an earlier DevKit starts a process; releases before this one also keep the new app.
- Start the `runtime-owner` job of a Mac once per installation: the installer killed the process launchd had just started and started a second one.

## 0.327.0 — 2026-12-23

Stops asking public repositories for English: a repository that wants its documents and comments in one script now says so itself.

### ⚠️ Breaking changes

**Who must act:** Repositories that list exceptions in `rules.englishText` of `.passport.json`, or that call `devkit quality english-text`.

- `rules.englishText` is removed from the passport; delete the key ([quality/README.md](./quality/README.md#the-script-a-repository-writes-in)).
- `devkit quality english-text` is replaced by `devkit quality prose-scripts`, which checks nothing until the passport declares `rules.proseScripts`.

### Added

- Add `rules.proseScripts` to `.passport.json`: the Unicode scripts a repository writes its documents and comments in, such as `["Latin"]` or `["Han", "Latin"]` ([passport.md](../../docs/architecture/passport.md)).
  - Strings, labels, dictionaries and test samples are data and are never judged, so there is no list of exceptions.

### Changed

- Leave the language of a `public-source` repository to its author: `devkit quality check` no longer refuses letters of other scripts unless the repository asks for it.

## 0.326.0 — 2026-12-23

Gives every stage of a publication its state and times, and forgets the failure of a run without a plan once a repeat of it passes.

### Added

- Add `stages` to each publication of `readNodePublications()`: every planned stage with its state, start, end and duration, named as the steps of a run are ([release-observation.md](../../docs/architecture/release-observation.md#publications-in-flight)).
  - A stage the run went past without a record is `unrecorded` and never `passed`.

### Fixed

- Leave a failure out of `unplannedFailures` of `readNodeRunProgress()` once the same author repeats the run and it passes ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md)).
  - The repeat is the run of the same project, label and author that began after the failure ended; when it fails again, only the last failure is told.

## 0.325.0 — 2026-12-23

Adds one reader from a directory to its project and face, and releases DevKit by the contract applications install products by.

### ⚠️ Breaking changes

**Who must act:** Scripts that call DevKit's `install.sh` with `--dir` or read its `--json` line, and readers of a release's `manifest.json`.

- `install.sh` takes a local release with `--from` instead of `--dir`, and its `--json` line reports `action`, `fromVersion` and `toVersion` ([publication.md](../../docs/architecture/publication.md)).
  - It refuses an older version than the installed one and a second installation at the same time with exit code 2.
- `manifest.json` of a DevKit release follows `stitch-release/1` instead of `stitch-release-manifest/v1`; installed nodes do not read it.

### Added

- Add `stitchdevkit/project` with `describeProject(directory)` and `readProjectPicture(directory, sha256)`: the project, repository, checkouts and declared face of any directory ([passport.md](../../docs/architecture/passport.md#from-a-directory-to-its-project-and-face)).
  - Resolves a checkout by its own `identity.project` or by the neighbouring working half that names it as `source`, answers `null` when declarations disagree, shows the face a checkout declares even when it names no project, and on a repeated call with unchanged files reads no content and starts no `git` process.
- Add `stitchdevkit/project/browser` with the Zod schemas of that answer (`ProjectDescriptionSchema`, `ProjectCheckoutSchema`, `ProjectFaceSchema`, `ProjectPictureSchema`) and no `node:` import.
- Add `stitchdevkit/release/installable` and `devkit installable seal|verify|prove` for a product that releases by `stitch-release/1` ([installable-release.md](../../docs/architecture/installable-release.md)).
  - `seal` writes `manifest.json`, `SHA256SUMS` and one or two signatures; `prove` runs `install.sh` in clean home folders and fails on an installer that skips the signature, installs an older version or lets two run at once.
  - A key the product keeps as a spare is left out of the signing with `--sign-with <key id>` (`signWith`); a missing key nobody left out is still refused.
- Add `stitchdevkit/product`: DevKit described for an installer (id, repository, command, public keys), data alone.
- Add `devkit status --brief --json`: one line for an installer, exit code 0 in every state ([node-update.md](../../docs/architecture/node-update.md)).
- Add `readNodePublications()` to `stitchdevkit/release/run-observation`: the publications a machine conducts now or ended within ten minutes, with who started each, its stage, plan and expected end ([release-observation.md](../../docs/architecture/release-observation.md#publications-in-flight)).
  - Reads the end of the journal alone, joins a release reported by two registries into one, and tells a run whose publisher died from one that is still going: the conductor now records its process with every transition.
- Add `unplannedFailures` to the answer of `readNodeRunProgress()`: failed runs that declared no plan, such as `devkit run -- <command>` ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md)).
- Accept a `SHA256SUMS.sig` of two signatures in `devkit update` and `install.sh`, so a release can be signed with the old and the new key while the key changes.
- Refuse text in another language in a repository that declares `public-source`: a step of `devkit quality check` and `devkit quality english-text [--staged]` for a commit hook ([quality/README.md](./quality/README.md)).
  - A dictionary or a catalog of translations is named with its reason in `rules.englishText.allow` of `.passport.json`.
- Add the ready Chinese vocabulary of task and journal markup, `"vocabulary": "zh"` ([passport.md](../../docs/architecture/passport.md)).

### Changed

- Upgrade the bundled `stitchkit` dependency to `0.149.0`, the first release with `stitchkit/products` (and `stitchkit-tui` dev dependency to `0.6.0`).
- Resolve dependencies from the local Bun cache first during `devkit consumer-update` (`bun install --prefer-offline`); a version the cached manifest does not list is still fetched from the registry.

### Fixed

- Record the end of a publication in under a second on a machine with a long history ([release-observation.md](../../docs/architecture/release-observation.md)).
  - Writing `verified` folded the whole ledger to close abandoned runs of the package: six seconds with fourteen thousand records, of the ten a journal write is given before it is reported as not recorded.
- Leave the packages in folders Git ignores alone in `devkit preview`, `devkit consumer-update` and the other commands that look for a project's `package.json` files ([consumer-adoption.md](../../docs/architecture/consumer-adoption.md)).
  - A copy of an older release kept in an ignored folder was pinned and installed into, and then kept `devkit preview` red.
- Leave a `package.json` that nothing installs alone in `devkit preview add` and `retire`, and name it as skipped ([dev-delivery.md](../../docs/architecture/dev-delivery.md)).
  - A template outside `workspaces` and without a `bun.lock` was installed into, and one dependency no registry has failed the whole command.
- Conclude release transitions, invoke `deployObserver.terminal`, and record node observation lifecycle events after a successful `devkit deploy verify` ([release-engine.md](../../docs/architecture/release-engine.md)).
  - Preserves `previousSha`, `processActivation`, `productRelease`, and stage timing from release metadata, writes the invocation pointer and `release.lifecycle/v1` event when an invocation ID is present, resolves node-assigned `runtimeRoot` before delivering `release-transition/v4` to `stateDirectory` and `deployObserver.terminal`, and keeps failed `deploy verify` runs silent with exit code 1.
- Wake the resident release observer for the first record of a journal whose directory appears while its watch is being armed ([node-control-plane.md](../../docs/architecture/node-control-plane.md)).
  - Watches a directory's ancestors before asking whether the directory exists, so its creation is always an event; the record could stay undelivered until the next change on the node.

## 0.324.1 — 2026-12-22

Updates StitchKit to 0.148.2, rebuilds or guards stale packages in preview add, retries HTTP readiness on startup, and fixes changelog scans.

### Changed

- Upgrade the bundled `stitchkit` dependency to `0.148.2` (and `stitchkit-tui` dev dependency to `0.5.22`).

### Fixed

- Stop `devkit preview add` from packing stale `dist` artifacts when a package tree has edits newer than its build output ([dev-delivery.md](../../docs/architecture/dev-delivery.md)).
  - Runs `bun run build` before `bun pm pack` when `scripts.build` is declared without `scripts.prepack` (or a direct-build `prepare`), verifies declared built entry files under `dist`/`build`/`lib`/`out`, refuses stale or missing built outputs without a build script (`package-preview-stale-build`, `package-preview-build-missing`), and leaves source-only packages unchanged.
- Poll managed application HTTP readiness probes until `timeoutMs` instead of failing immediately on a cold-start `ECONNREFUSED`.
  - Retries connection errors and `5xx` responses across the role's declared timeout window, checks role process liveness to fail fast if the supervised unit exits, fails immediately on `4xx` or JSON mismatches, and reports the actual elapsed wait time.
- Treat `### Breaking changes` without a warning emoji as a Keep a Changelog category heading in `product-changelog-scan`.
  - Makes the optional warning emoji and variation selector (`⚠\uFE0F?`) an atomic optional group so `### Breaking changes` is carried into the cut release instead of being classified as an unknown component under `## Unreleased`.

## 0.324.0 — 2026-12-21

Blocks build-workspace and owner-home-path leaks, adds post-build hooks and private-names scanning, and flags CJS path globals in ESM.

### Added

- Refuse relocated non-Next outputs that embed `<runtimeRoot>/build-workspace` immediately after `withStableBuildWorkspace` clears the transient workspace ([release-acceleration.md](../../docs/architecture/release-acceleration.md)).
  - Scans the candidate's built outputs (excluding `.next` paths, declared `buildCaches`, `*.map` source maps, and binaries) in bounded chunks for both file contents and symlink targets against `<runtimeRoot>/build-workspace` and its `realpath` equivalent, failing closed with `build-workspace-path-leak` before finalization or activation.
- Add optional `commands.postBuild` to release project declarations so post-build smoke checks run in `releases/<sha>` after `build-workspace` removal and before finalization ([release-acceleration.md](../../docs/architecture/release-acceleration.md)).
  - Executes through `runReleaseBuildWaves` (preserving hermetic environment, bounds, and resource admission), verifies tracked-file cleanliness afterward, skips artifact adoption and zero-build selective plans, and integrates with `release-explain`, capability rules, producer builds, and local candidate checks.
- Add the blocking `no-cjs-dirname-filename` semantic quality rule in `devkit quality check` and `devkit quality scan` ([quality README](./README.md)).
  - Flags free runtime references to CJS `__dirname` and `__filename` in ESM sources (including `typeof __dirname`, ambient `declare` bindings, type-only imports, and runtime TypeScript constructs) while skipping `.cjs`/`.cts`, `.d.*`, tests, shadowed bindings, non-computed properties, and non-ESM scripts under `public/`, with `// cjs-dirname: <reason>` exemptions and idle-exemption refusal.
- Add the two-layer `owner leaks` quality gate (`owner-home-path` and external `--private-names` / `DEVKIT_PRIVATE_NAMES`) to `devkit quality check` and standalone `devkit quality owner-leaks` ([quality README](./quality/README.md)).
  - Runs structural `owner-home-path` scanning by default with ceiling `0` on non-`own-private` repositories (catching real macOS `/Users`, Windows `C:\Users`, `file:///home`, and Linux `/home` home-directory paths while allowing synthetic placeholder usernames, HTTP(S) URL pathnames, web/API routes under `/home`, and documented `// owner-home-path: <reason>` fixture exemptions).
  - Supports external private-names dictionaries via `--private-names <file>` or `DEVKIT_PRIVATE_NAMES` (with `#` comments, whole-word Unicode boundaries, and `prefix:<literal>` substrings for LAN subnets, host prefixes, and paths), failing closed on missing or invalid explicit files without disclosing dictionary entries on clean runs so companion `-dev` workspaces can wire `private-names.txt` and drop local counter duplicates.

### Fixed

- Stop standalone compiled `devkit` binaries (`/$bunfs`) from crashing with `ENOENT: no such file or directory, realpath '/$bunfs'` when running release commands inside projects without installed `node_modules` ([devkit-cli.md](../../docs/architecture/devkit-cli.md)).
  - Answers `--help` offline for all project release commands (`release`, `releases`, `deploy`, `explain`, `check`, `rollback`, `launch-diff`, `setup`, `bind`) before inspecting declarations or `node_modules`, skips `realpath` on virtual `$bunfs` package roots, and returns a structured `release-project-install-required` refusal with `Next: bun install` when project dependencies are missing.

## 0.323.0 — 2026-12-21

Isolates multi-project traffic-switch services with ownership and reconcile, exports read-only routes and tolerant host-app schemas, and fixes rollbacks.

### Added

- Add node-wide `devkit-switch` reconciliation and `catalog <-> devkit-switch <-> nginx` ingress parity checks to `devkit apps reconcile` and node switch inspection ([traffic-switch.md](../../docs/architecture/traffic-switch.md), [host-apps-operator.md](../../docs/architecture/host-apps-operator.md)).
  - Restores missing switch services from active catalog rows, migrates owned legacy unscoped names in place without dropping traffic, backfills missing service owners, and flags stale targets, foreign route conflicts, and nginx vhosts bypassing `devkit-switch`.
- Export declared catalog routes, boot readiness probes, and live `devkit-switch` binding status on `HostAppRow` and `node-snapshot-read` (`apps` section) ([node-contract.md](../../docs/architecture/node-contract.md), [host-apps-operator.md](../../docs/architecture/host-apps-operator.md)).
  - Populates additive `routes` (`routeId`, `pathPrefix`, `upstream`, `switchBinding`) and `healthProbe` (`kind`, `path`, `url`) fields from active runtime manifests and live switch state without breaking existing strict snapshot readers.
- Export browser-safe tolerant host-app row and snapshot read schemas (`CompatibleHostAppsSnapshotReadSchema`, `CompatibleHostAppRowReadSchema`, and nested route/probe/switch-binding schemas) from `stitchdevkit/release/read-only` and `stitchdevkit/release/contracts` ([node-contract.md](../../docs/architecture/node-contract.md)).
  - Lets read-only consumers parse mixed-version `host-apps-snapshot` payloads directly without maintaining local schema copies or dropping forward-compatible fields.

### Changed

- Scope `devkit-switch` service names by project identity (`<projectId>-<deploymentId>-<environment>-<routeId>`) and enforce deployment `owner` metadata across deploy, replace, and atomic in-place `POST /v1/services/{name}/rename` ([traffic-switch.md](../../docs/architecture/traffic-switch.md)).
  - Prevents multi-project nodes sharing `deploymentId`, `environment`, and `route.id` from overwriting one another's routes, refuses foreign ownership collisions with `409 owner-conflict`, keeps `GET /v1/status` backwards compatible unless `includeOwner=1` is requested, and transparently migrates owned legacy unscoped entries on deploy or reconcile.

### Fixed

- Allow `devkit rollback` to activate and publish retained releases whose sealed `runtime-manifest.json` differs from the current checkout's `devkit.config.ts` routes or boot probe ([production-runtime-manifest.md](../../docs/architecture/production-runtime-manifest.md)).
  - Validates retained manifest integrity against `releaseSha`, deployment identity, `active.json`, `.release.json` `supervisorDefinitionSha256`, revision-bound systemd unit digests, and sealed boot probes while keeping forward `candidate` admission strict against drift and rejecting tampered retained artifacts.
- Backfill missing `owner` metadata in `devkit-switch` for `singleInstance` `pause` services across pause, overlap co-deploy, disruptive handoff, settle, and reconcile paths ([traffic-switch.md](../../docs/architecture/traffic-switch.md)).
  - Uses atomic in-place `POST /v1/services/{name}/rename` (`from === to`) so live traffic and `lastSwitchAt` stay uninterrupted while foreign deploys are blocked with `409 owner-conflict`.

## 0.322.0 — 2026-12-20

Closes project declaration v1 reading, adds stopped dev-stand Next cache retention, fixes resident shutdown and Postgres drops, and canonicalizes types.

### ⚠️ Breaking changes

**Who must act:** Projects still carrying a schema version 1 `project.json` when running releases or `devkit quality` environment checks.

- Remove `project.json` schema version 1 reading and require schema version 2 across release environment validation and log redaction ([breaking changes register](./CONSUMER_BREAKING_CHANGES.md), [release-engine.md](../../docs/architecture/release-engine.md)).
  - Removes `ProjectDeclarationVersion1` and `schemaVersion === 1` handling from `DeclaredEnvironment`, `parseDeclaredEnvironment`, and `stage-runner`; declarations with `schemaVersion: 1` are now refused with `project-declaration-invalid`.

### Added

- Add `devkit prisma generate` for watch-safe Prisma client generation, `devStandFromApp` oneshot job wiring, and `devkit doctor` Prisma hygiene checks ([prisma-generation.md](../../docs/architecture/prisma-generation.md), [devkit-cli.md](../../docs/architecture/devkit-cli.md), [dev-stands.md](../../docs/architecture/dev-stands.md)).
  - Computes canonical SHA-256 input and output fingerprints (`devkit-prisma-fingerprint/v1`) stored inside gitignored generator output directories, skips unchanged runs without touching files, stages regeneration in `node_modules/.cache` with watch-safe atomic swaps (new/changed files before entrypoints, obsolete removals last), injects a shared `prisma-generate` oneshot job in `devStandFromApp` for `migrate: prisma(...)` declarations, publishes `DevkitPrismaGenerateOutputSchema` on `stitchdevkit/cli`, and flags unignored Prisma outputs or Git-tracked schema fingerprints in `devkit doctor`.
- Add `devkit dev-stand-next-cache-plan` and `devkit dev-stand-next-cache-apply` for stopped dev-stand `.next/dev` and `.next/diagnostics` retention ([dev-stands.md](../../docs/architecture/dev-stands.md), [devkit-cli.md](../../docs/architecture/devkit-cli.md), [node-contract.md](../../docs/architecture/node-contract.md)).
  - Plans and applies digest-bound removals (`dev-stand-next-cache-plan/v1` and `dev-stand-next-cache-receipt/v1`, with browser-safe tolerant readers on `stitchdevkit/release/contracts` and `stitchdevkit/release/read-only`) guarded by role `WorkingDirectory=` status, `release-memory` pause holds, active DevKit runs, `/proc` liveness, `withDevStandLock`, and single-mount anchored renames while protecting active stands and `.next/cache`.

### Fixed

- Canonicalize relative `TSImportType` references in emitted `.d.ts` files back to their defining declaration module instead of re-export barrels.
  - Eliminates `import("../../read-only.js").OpenEnumValue` leaks from `types/release/src/node/` and barrel back-edges across the package so `stitchdevkit/release/contracts` stays strictly within its browser-safe source closure and consumers emitting `.d.ts` never reference `stitchdevkit/release/read-only`.
- Harden `stitchdevkit-node-read` graceful shutdown and socket recovery so clean `SIGTERM` stops always exit `0` without lingering watchers or unhandled peer socket resets ([node-control-plane.md](../../docs/architecture/node-control-plane.md)).
  - Closes all shared worktree watchers on shutdown, guards socket-open and peer-reset failures, restores clean exit correspondence after socket recovery, and serializes `dev:deliver` surface holds under the `node-update` state lock.
- Avoid PostgreSQL `DROP DATABASE ... WITH (FORCE)` permission failures and retry transient autovacuum races when dropping recovery scratch databases ([migration-safety.md](../../docs/architecture/migration-safety.md)).
  - Disables new connections, terminates own-role client sessions, drops without `WITH (FORCE)` so non-superuser `CREATEDB` owners cancel background autovacuum workers, retries transient `55006` occupancy with exponential backoff up to 30 seconds, and fails immediately on non-retryable errors.

## 0.321.0 — 2026-12-20

Unifies process management and cross-platform dev stands, adds L7 route logs and document block schemas, and hardens preview and release reads.

### ⚠️ Breaking changes

**Who must act:** Consumers reading `host-apps-snapshot` or `stitchdevkit/node` rows, scripts invoking `devkit dev quick` or scraping bordered `devkit apps` output, hosts sharing `apps-control/current.jsonl` with older CLIs, and repositories with invalid `base-*` blocks under `docs/`.

- Retire `quick-run` naming and separate management origin from deployment environment on `host-apps-snapshot/v4` ([breaking changes register](./CONSUMER_BREAKING_CHANGES.md), [host-apps-operator.md](../../docs/architecture/host-apps-operator.md), [quick-run.md](../../docs/architecture/quick-run.md)).
  - Adds required `management: 'release' | 'declared' | 'ad-hoc'` (`HostAppManagementSchema`), replaces synthetic `environment: 'quick-run'` with honest `--environment` (defaulting to `'local'`, rejecting `'quick-run'`), removes the `targetId: 'process'` placeholder, and removes `devkit dev quick`.
  - Projects `host-apps-snapshot/v4` cleanly to `v2`/`v3` for older readers and emits `source: 'ad-hoc'` (while tolerating legacy `source: 'quick-run'` filters) in `stitchdevkit/node`.
- Emit compact flat TSV instead of box-drawn ASCII tables in non-interactive and agent-detected `devkit apps` output ([devkit-cli.md](../../docs/architecture/devkit-cli.md)).
  - Eliminates border noise in piped and agent output while keeping interactive PTY TUI and `--json` contracts intact.
- Validate fenced `base-*` document data blocks during `devkit quality check` ([document-data-blocks.md](../../docs/architecture/document-data-blocks.md)).
  - Repositories with invalid JSON, invalid `tone`, or unknown fields inside `base-*` fenced blocks now fail `devkit quality check`.

### Added

- Export canonical browser-safe document data block schemas and validators from `stitchdevkit/quality/document-blocks` plus `devkit quality doc-blocks` ([document-data-blocks.md](../../docs/architecture/document-data-blocks.md)).
  - Covers all eight `base-*` block schemas (`base-callout`, `base-metrics`, `base-flow`, `base-timeline`, `base-graph`, `base-offers`, `base-benchmark`, `base-bench`) and generic hyphenated `RecordsBlock` arrays with strict unknown-field (`droppedFields`) detection, nested fence handling, and `--schemas` JSON Schema export without React or Node dependencies.
- Support cross-platform `devkit.dev.ts` roles with `platforms` (`linux` | `darwin`), named `profiles`, macOS `processType`, and `boot: 'auto' | 'manual'` policies ([dev-stands.md](../../docs/architecture/dev-stands.md)).
  - Isolates stale cleanup and cross-profile dependencies per selected `--profile`, implements working `devkit dev down --persist` on macOS `launchd`, applies platform-aware validation on `.app` and memory fields, and preserves repository-anchored `cwd`.
- Unify process lifecycle controls in `devkit apps start | stop | restart | logs <project | deployment | target>` and expand `devkit process` parity ([host-apps-operator.md](../../docs/architecture/host-apps-operator.md), [quick-run.md](../../docs/architecture/quick-run.md)).
  - Adds `devkit process update`, `--no-boot`, `stop --persist`, `--readiness`, `--dry-run`, `logs --match`/`--flush`, `export --project` with `processType` and `boot`, honest macOS `enabledState`, and launchd label support in `apps-control` (while keeping single-release `devkit apps restart --json` backwards compatible and keeping production `remove` disallowed).
- Add read-only `node-route-logs-read` (`node-route-logs-page/v1`) over the resident read socket and sliding-window L7 HTTP metrics from `devkit-switch` and node-owned nginx access logs ([node-contract.md](../../docs/architecture/node-contract.md), [traffic-switch.md](../../docs/architecture/traffic-switch.md)).
  - Exposes cursor-paginated, secret-sanitized request logs attributed to `projectId`/`routeId` alongside per-route and summary RPS, status-class counts, error rates, and p50/p75/p95 latencies, exported on `stitchdevkit/release/contracts` and `stitchdevkit/release/read-only`.

### Changed

- Group ad-hoc processes by project in `devkit apps` TUI and walk up repository ancestors to resolve `.passport.json` identity and presentation for processes started in monorepo subdirectories ([host-apps-operator.md](../../docs/architecture/host-apps-operator.md), [quick-run.md](../../docs/architecture/quick-run.md)).
  - Adds `--project` override on `devkit process run` and renders distinguishable per-process labels inside grouped views.

### Fixed

- Allow library manifests declaring a package in both `peerDependencies` and an install section across `devkit preview`, `doctor`, `verify`, release guards, and `consumer-update` ([dev-delivery.md](../../docs/architecture/dev-delivery.md)).
  - Covers `devDependencies`, `dependencies`, and `optionalDependencies` alongside `peerDependencies`, leaving `peerDependencies` semver ranges untouched while still refusing duplicate install sections (`package-preview-manifest-invalid`) and local `file:` specs inside `peerDependencies`.
- Keep `apps-control/current.jsonl` forward-compatible across mixed CLI versions so newer `surface` or `target.kind` values do not corrupt the journal for readers ([host-apps-operator.md](../../docs/architecture/host-apps-operator.md)).
- Allow historical pre-migration `stopExitPolicy`, `interpreterArgs`, and `restart` fields inside `processActivation.predecessorBindings` when reading serving release metadata during `prepare` ([production-runtime-manifest.md](../../docs/architecture/production-runtime-manifest.md)).
- Allow hardlinked `.passport.json` files inside node-assembled releases when reading release presentation, restoring project icons and covers built from shared workspaces ([release-acceleration.md](../../docs/architecture/release-acceleration.md)).
- Preserve active registry readability when a retained release uses an older runtime manifest schema or legacy log namespace format, preventing false `corrupt-registry` and `nodeRuntimes.unreadableHolders` degradation in `devkit apps doctor` ([production-runtime-manifest.md](../../docs/architecture/production-runtime-manifest.md)).
- Restrict coding-agent environment detection to runtime agent variables so `CODEX_APP_SERVER_USE_LOCAL_DAEMON=1` on macOS GUI sessions no longer disables interactive `devkit` TUI and colors ([devkit-cli.md](../../docs/architecture/devkit-cli.md)).
- Honor the exact `--tarball` archive filename in `dev-delivery-remote` and print the underlying `error.cause` on candidate installation failure ([dev-delivery.md](../../docs/architecture/dev-delivery.md)).

## 0.320.0 — 2026-12-19

Lighter node read service, release installs from a kept cache, and gates that say what they waited for and used.

### Added

- Say what each release gate spent: `queuedMs`, `runMs`, its local memory `admission` and its process tree's `peakRssBytes`, in `gate.finished`, in the source-gates timing of the release result (`gates[]`) and in the summary ([release-engine.md](../../docs/architecture/release-engine.md)).
  - A consumer's 32 checks that declare no memory ran one after another, and a 0.3 s check read as 62 s; the summary now names `exclusive-unbudgeted ×32` beside the queue, with the peaks to declare `buildResourceLimits.memoryMb` from.
- Keep the packages a release downloaded in the operator's install cache (`~/.cache/stitchdevkit/install-cache`) for the next local check, direct source gate and producer build ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md)).
  - Every release downloaded every package again: 61 and 69 s of two releases with the same `bun.lock`. The cache starts again after eight distinct lockfiles, and only while no install holds it.

### Changed

- Start alone a local command whose declared memory does not fit the machine's free memory with nothing else running (`alone-short-of-memory`), instead of refusing it ([release-engine.md](../../docs/architecture/release-engine.md)).
  - A command that declares nothing starts in that state, so a declaration turned a passing release red. A cgroup headroom it exceeds, more than the machine's total memory, a node run place it does not fit, and a machine with no memory free still refuse it.

### Fixed

- Run the resident's `reclaimableBytes` walks one at a time, and wait inline only for the walk that runs now ([dev-stands.md](../../docs/architecture/dev-stands.md)).
  - After every update the first read started a walk per stand at once, and each turn of the event loop served all of them: `apps list --json` answered `RESIDENT_READ_UNAVAILABLE` for about 40 seconds, a `node-snapshot-read` took up to 42 s, and the release of 0.319.1 failed its `status` stage that way.
  - A stand whose walk is queued behind another reads `reclaimableBytes: null` until it is done, instead of holding the read for its inline budget.
- Reuse a dev stand's source scan for five minutes across resident reads, instead of one ([dev-stands.md](../../docs/architecture/dev-stands.md)).
  - One round over 28 stands walks some 60,000 files for about a second of a core, so a scan a minute still kept `stitchdevkit-node-read` at two percent of a core; a stand turns idle after an hour by default, and `node-dev-stand sweep`, which parks, walks the tree itself.
- Parse the node's application control and failure journals again only when a file's `dev:ino:size:mtime:ctime` moves ([node-contract.md](../../docs/architecture/node-contract.md)).
  - The resident's event indexer read both journals whole every two seconds and checked every line against its schema, which was most of its CPU between reads.
- Observe the systemd roles of every dev stand with one `systemctl show`, instead of one process per role ([dev-stands.md](../../docs/architecture/dev-stands.md)).
  - A unit the batch does not answer for by its own name, such as an alias, and a failed batch are still asked unit by unit.
- Hash a node runtime binary again only when its `dev:ino:mtime:ctime:size` moves ([host-apps-operator.md](../../docs/architecture/host-apps-operator.md)).
  - Every `node-snapshot-read` hashed the 100 MB Bun binary for `nodeRuntimes`; a binary rewritten in place is still read again and refused as `digest-mismatch`.
- Reclaim the record of a named run whose owner was killed between publishing it and removing its staged copy ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md)).
  - Only the holder of a run's lease writes in its directory, so the next root now removes staging of a lease nobody holds at any age; it kept a seconds-old copy for an hour, and the directory could not be removed.
- Find a `devkit dev logs --match` across the whole window, not only in its last 5,000 entries ([dev-stands.md](../../docs/architecture/dev-stands.md)).
  - `journalctl --grep` searches the window on Linux and the whole rotated log is read on macOS, so `-n` bounds the matches; the node's target log read and the host apps journal search the same way. A day of a busy unit had 210 matches and the command returned 22.
  - A read past the 8 MiB output budget refuses as `dev-stand-logs-output-budget-exceeded`, naming the units and what to ask instead.
- Order a batch land whose graph reaches an asset import ([batch-land.md](../../docs/architecture/batch-land.md)).
  - An import of `./x.png` names the file and is no longer looked for as `x.png/index.ts`, and a candidate under a file (`ENOTDIR`) or naming a directory (`EISDIR`) is absent; the whole check failed with `ENOTDIR` before.
  - `devkit land` in the standalone host binary runs the project's installed `stitchdevkit`, and refuses as `land-project-install-required` without one, instead of `Cannot find native binding`.
- Renew a worktree subscription of a quiet tree without walking it with `git status` or spawning `git` for loose `HEAD` refs ([node-control-plane.md](../../docs/architecture/node-control-plane.md)).
  - The shared watch keeps the validated summary of its last read while it has delivered no event and `HEAD` and the branch answer as before, reading standard loose `.git/HEAD` and `refs/heads/<branch>` files directly with fallback to `git` for packed refs, unborn branches, linked worktrees and reftables; a panel holding eight trees otherwise asked for `git status` and `rev-parse` dozens of times a minute. Directory scans in the watcher and root checks use synchronous metadata reads.
- Read a `node-target-log-read` page for about half its former cost ([node-contract.md](../../docs/architecture/node-contract.md)).
  - A 200-line page cost the resident 68 ms of a core: the binding digest of every cursor was hashed again for each line, each journald entry was checked with a schema built for it, and journald sent every field it keeps. The digest is now remembered per binding, an entry is checked as a plain object, and `journalctl` is asked for the four fields a page reads; a page costs 30–35 ms.
- Check a dev stand's recoverable paths under one held walk per parent directory, with the walk's metadata asked on the calling thread ([dev-stands.md](../../docs/architecture/dev-stands.md)).
  - Every `node-snapshot-read` opened and resolved a stand's root again for each of its paths, 49 times for 28 stands and 40 ms of a core; one walk per parent is 23 ms, and 2.5 ms with the walk's `lstat`, `realpath`, `open` and `close` synchronous, with the same refusal of a link or another filesystem.
- Ask the small files and the metadata a resident read touches on every request synchronously: `readBoundedRegularBytes`, the stat fingerprints of the read caches, a dev stand unit's bounded read and the walk that finds a node's checkouts ([host-apps-operator.md](../../docs/architecture/host-apps-operator.md)).
  - Bun hands each asynchronous filesystem call to a worker of its pool and back, which measured about fifteen times the call itself (21.6 against 1.4 ms of a core for the same 217 calls); finding a node's dev stands fell from 41 to 9 ms of a core per read, and a whole `node-snapshot-read` from 152 to 120 ms. The functions keep their signatures.
- Compress a gzipped node or host apps snapshot synchronously in the resident ([node-contract.md](../../docs/architecture/node-contract.md)).
  - The same bytes in under 1 ms of a core instead of 11 to 22 for a 144 KB node snapshot; the reader still expands asynchronously, so its timeout ends an expansion that would not stop.
- Take the node event indexer's two-second pass with synchronous file calls ([node-contract.md](../../docs/architecture/node-contract.md)).
  - The journals, watermarks, run admission registry, run policy, memory pause records, the release observation's quiet check and the kernel lock's open, trace and close no longer go through Bun's thread pool; a pass costs 4 ms of a core instead of 7.
- Validate a host apps snapshot once, in the operator that builds it ([host-apps-operator.md](../../docs/architecture/host-apps-operator.md)).
  - The dev stand overlays and the node plane validated the whole snapshot again, three times a read; each now validates what it adds, and a snapshot costs 24 ms of a core instead of 31.
- Walk a dev stand's `reclaimableBytes` again after six hours instead of one, and at once when a recoverable path changes ([dev-stands.md](../../docs/architecture/dev-stands.md)).
  - One round over 29 stands and 22 GB costs 27 s of a core, which hourly was 0.76% of a core of the resident read service on its own; the count is shown and decides nothing.
- Ask an application's interpreter its version again only when the file behind its path moves, also when `ExecStart` names it by a link ([node-contract.md](../../docs/architecture/node-contract.md)).
  - A stopped application's `/usr/local/bin/bun` is a link, and a link was never kept: every `node-snapshot-read` started `bun --version` nineteen times on a node of dev stands. A link moved to another binary, and a binary rebuilt in place, are asked again.
- Fold the recent publications of `releases` again only when the publication journal moved ([node-contract.md](../../docs/architecture/node-contract.md)).
  - A journal changed within the last second is folded on every read, because two changes in one tick of the file clock leave the same timestamp.
- Start the resident reader with `BUN_GC_TIMER_DISABLE=1` and `MIMALLOC_SCAVENGER=0` in its systemd unit and its LaunchAgent ([host-apps-operator.md](../../docs/architecture/host-apps-operator.md)).
  - Bun's timed collections were half of the reader's CPU under ordinary polling (3.67% of a core with the timer and 1.86% without it, at the same memory), and mimalloc v3's 100 ms `mi-scavenger` thread spent another ~0.55% of a core waking continuously; disabling only the periodic scavenger thread leaves normal allocator purging (`purge_delay` and `purge_decommits`) intact so RSS stays bounded.
- Share one per-snapshot `systemctl show` batch across `apps`, dev-stand roles and boot-start observation, and batch traffic-switch socket and service checks into one `systemctl show` ([node-contract.md](../../docs/architecture/node-contract.md)).
  - A full `node-snapshot-read` previously ran `systemctl show` four times over the same dev-stand units and three separate queries for the traffic switch; the batch runs once per snapshot without caching across requests.
- Skip redundant full-snapshot Zod re-validation and uncompressed `JSON.stringify` on producer-validated snapshots and gzipped resident responses, and write `resident-read/audit.jsonl` synchronously ([node-contract.md](../../docs/architecture/node-contract.md)).
  - Unmarked or external payloads still go through full schema parsing fail-closed.
- Serialize `canonicalJson` in a single validating pass without cloning intermediate objects or calling `Object.defineProperty` per key ([node-contract.md](../../docs/architecture/node-contract.md)).
  - Cuts `canonicalDigest` CPU across node snapshot sections by ~37% while keeping every depth, node, byte, cycle, accessor and `-0` refusal unchanged.
- Stagger initial dev-stand source-scan cache expirations across the five-minute TTL window and skip directory/symlink `lstatSync` calls in `scanStandSources` ([dev-stands.md](../../docs/architecture/dev-stands.md)).
  - Warming dozens of stands on the first snapshot previously expired all of them together five minutes later in a single ~1 s read; no entry stays cached past the five-minute TTL.
- Memoize unchanged resident metadata reads by stat fingerprint and back off the idle event indexer timer ([node-contract.md](../../docs/architecture/node-contract.md)).
  - Dev-stand unit roles, checkout paths, unit declarations, engine freshness and host-apps profile reads re-parse only when their stat fingerprint moves; the event indexer watches `release-memory-pauses/` and uses a 10 s fallback timer while idle (2 s while active).
- Parse a node event segment once and then only past where the last read ended, instead of reading the whole segment on every `node-events-read` ([node-contract.md](../../docs/architecture/node-contract.md)).
  - Each events poll read and validated 3.5 MB and 9,000 records, a quarter of the resident's time; a segment that is not the inode held, or does not end where the last read did, is read whole again.
- Parse `release-memory-pauses/history.jsonl` and `run-arrivals.json` again only when a write replaced them ([node-contract.md](../../docs/architecture/node-contract.md)).
- List an observation journal's `entries/` again only when the directory moved, for readers of its tail ([release-observation.md](../../docs/architecture/release-observation.md)).
  - The resident listed, filtered and sorted 13,000 record names of the publication journal on every poll; a directory changed within the last second is listed on every read.
- Take the given `within.directory` for a run's compiler places in `withRunCompilerPlaces`, handed to `within.owner`, so a run started as root shares one set of places with the account its processes run as ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md)).
  - DevKit's gate decides its places once for every stage: the suite and the native lane had each taken the whole envelope for two compilers, and four `tsc` in one 9 GiB scope ended a gate with `gate-scope-out-of-memory`.

## 0.319.1 — 2026-12-18

Stops the node read service from walking dev stand trees on every read, and proves events from older node readers.

### Fixed

- Prove with `verifyNodeSourceEvidence` a delivered event that leaves out an optional field its owner record carries, such as `payload.availability.slowAnswers` delivered by a node reader older than the writer.
  - The delivered event may leave out keys of the projection, never change or add one; its stated `acceptedProjectionDigest` must then be the digest of the event as delivered.
  - A changed value, a key the owner never recorded, a missing required field and a digest of the whole projection are still refused with the field named.
- Keep a dev stand's measured `reclaimableBytes` while each recoverable path keeps its inode and modification time, instead of walking it again every 60 seconds ([dev-stands.md](../../docs/architecture/dev-stands.md)).
  - On a node with 28 stands, among them checkouts parked by `checkouts` in `dev-stand-parking.json`, the minute-long cache walked every `node_modules` once a minute, kept `stitchdevkit-node-read` at about a third of a core, and made a `node-snapshot-read` wait up to 250 ms per stand still being walked (median 5 s, from under 1 s).
  - An install that adds or removes entries, a tree replaced whole, a park and a wake each start a new walk, and an unchanged tree is walked again at least hourly; the count is shown and never decides a park.
- Reuse a dev stand's source scan for 60 seconds across resident reads, instead of 5 ([dev-stands.md](../../docs/architecture/dev-stands.md)).
  - A `node-snapshot-read` every 15 seconds walked the source trees of all 28 stands, some 60,000 files, on every read and kept `stitchdevkit-node-read` at about a tenth of a core.
  - The read shows a stand's last edit no more than a minute old; `node-dev-stand sweep`, which parks, still walks the tree itself.

## 0.319.0 — 2026-12-18

Upgrades to StitchKit 0.147.0 with declaration v2, moves raw artifacts to sources, adds macOS ProcessType, and unifies tree previews into vendor/.

### ⚠️ Breaking changes

**Who must act:** Projects bundling `stitchdevkit/release` on StitchKit older than `0.146.0`, repositories with sealed raw artifacts under `evidence/`, callers passing a switch after a value flag in `devkit quality`, macOS hosts adopting `--process-type`, and checkouts or scripts using `devkit preview try`/`restore`, `dev:deliver --consumer` without `--preview`, `.devkit/devkit-preview.json`, `devkit-preview/v2`, or `NpmInstalledRelease.devDelivery`.

- Unify consumer working-tree previews (including `stitchdevkit`) into `vendor/<slug>/` via `devkit preview add`/`retire` ([breaking changes register](./CONSUMER_BREAKING_CHANGES.md), [dev-delivery.md](../../docs/architecture/dev-delivery.md#a-family-package-from-a-working-tree-in-a-consumer)).
  - Removes `devkit preview try`/`restore` (now refused with `package-preview-command-removed`), `dev:deliver --consumer` without `--preview` (`dev-delivery-consumer-preview-required`), `dev:restore --consumer` (`dev-delivery-restore-consumer-removed`), `.devkit/devkit-preview.json` (`consumer-devkit-preview/v1`), `.devkit/dev-delivery-restore.json` (`consumer-dev-delivery-backup/v1`), `package-preview-devkit-refused`, doctor check `dev-delivery-active` (replaced by blocking `legacy-preview-form`), `.devkit/trials/`, `devkit-trial` catalogs, and `.devkit/dev-tarballs/`.
  - Every package writes `vendor/<slug>/<slug>-preview-<12hex>.tgz`, canonical `fileSpec` declarations (`file:./vendor/...` at root, `file:../../vendor/...` nested), `overrides.<name>` across every install root declaring the package (by workspace membership, not lockfile existence) or locking a copy in `bun.lock` (also backfilling already-active previews when a newly materialized boundary pulls them transitively), and one receipt at `.devkit/previews/<slug>.json` (`package-preview/v1`).
  - Bumps `devkit preview --json` (`DevkitCliOutputSchemas.preview` on `stitchdevkit/cli`) to `devkit-preview/v3` (dropping `trials`), narrows `NpmInstalledRelease.devDelivery` (`stitchdevkit`) to `kind: 'preview'` with `backedUpVersion: string | null`, and removes the unused `dev-sdk-restore-missing` member of `DevSdkRefusalCode`.
  - **Migration:** Run `devkit doctor` on any checkout with a retired form and execute its printed command: `devkit preview add <legacy-archive.tgz> --confirm` to migrate in place (preserving original pins), or `devkit preview retire <name> [--version <version>] --confirm` (`devkit consumer-update .` for `stitchdevkit`) to return directly to npm without editing manifests by hand for standard package-level entries. Orphaned empty/malformed `devkit-trial` keys and manual nested `overrides` selectors are reported with their exact path to remove.
- Raise the StitchKit floor of entrypoints that bundle `stitchdevkit/release` to `>=0.146.0 <1` (was `>=0.145.2 <1`) and drop the pre-`0.146.0` `FileReadingEnvFile` compatibility bridge ([breaking changes register](./CONSUMER_BREAKING_CHANGES.md), [release-suite.md](../../docs/architecture/release-suite.md)).
  - An entrypoint resolving `stitchkit` older than `0.146.0` is refused with `runtime-program-stitchkit-unsupported`.
  - `engine/environment-file-reading.ts` calls `readEnvFile(path, { required: true })`, `parseEnvFileText`, and `EnvError.is` directly; `readEnvironmentText` parses in memory synchronously without writing a temporary scratch file (`FileReadingEnvFile`, `TextReadingEnvFile`, and `environmentReading` are removed).
- Move `rules.rawArtifactRegistry` sealed-file scope from `<documentationRoot>/evidence/<slug>/<name>.md` to `<documentationRoot>/sources/<name>.md` and `<documentationRoot>/sources/<slug>/<name>.md` ([backlog-contract.md](../../docs/architecture/backlog-contract.md#immutable-history-and-exact-raw-artifacts)).
  - Aligns with `devkit-quality evidence` version 3, which reserves `<documentationRoot>/evidence/<task>/` exclusively for task evidence manifests; entries under `evidence/` are refused with `raw-artifact-scope-refused`.
  - Updates the `stage-in-reference` hint, `devkit-quality backlog --help`, [quality/README.md](./quality/README.md), and architecture documentation while keeping backlog-root, traversal, symlink, duplicate, and exact SHA-256 checks unchanged (directory `roots` still grant no backlog exemption).

### Added

- Support `project.json` schema version 2 (`stitchkit/declaration`): redact release stage logs by `env.variables[].secret` and validate the `number` shape ([release-engine.md](../../docs/architecture/release-engine.md#the-variables-a-project-declares)).
  - `DeclaredEnvironment` branches strictly on `schemaVersion` (`1 | 2`), accepts variables from both versions, and attaches `secrecy` only for version 2 (version 1 remains readable during the one-release migration window with `secrecy` absent and prior name heuristics preserved).
  - Under version 2, `env.variables[].secret` overrides name-based heuristics for declared names (`true` redacts regardless of name, `false` does not redact by name); URL-credential and token-prefix redaction remain active for every value, undeclared names keep the heuristic fallback, and an unreadable or invalid `project.json` causes stage-log creation to fail closed (`redaction-source-unavailable`).
  - Validates `shape: 'number'` with `z.coerce.number()` before switching a release (Zod v4 rejects `Infinity`, `-Infinity`, and `NaN` by default; accepts `0.25`, `1.5`, `1e3` and refuses `abc`, `Infinity`, `-Infinity`, `NaN` with the variable name only, never its value).
- Support `--process-type <Background|Standard|Adaptive|Interactive>` on `devkit process run` and `start` for macOS `launchd` LaunchAgents ([quick-run.md](../../docs/architecture/quick-run.md#launch-options-and-node-defaults)).
  - Reuses `LaunchdPlistConfigSchema.shape.processType`, writes `<key>ProcessType</key>` and optional `processType` in `stitchdevkit-quick-run:v1` ownership metadata (keeping plists byte-identical when omitted and existing plists without the field readable), surfaces `processType` in `status`/`list`, emits an `export` warning, and reloads changed values via `bootout` + `bootstrap`.
  - Refuses `--process-type` fail-closed on non-macOS hosts with `quick-run-args-invalid`. Upgrade the macOS host-installed `devkit` surface to `0.319.0` or later before passing `--process-type`, as earlier strict ownership readers reject the new key.

- Park idle checkouts that run nothing, declared by `checkouts` in `dev-stand-parking.json` ([dev-stands.md](../../docs/architecture/dev-stands.md#checkouts-without-roles)).
  - Every Git checkout with a `package.json` up to two levels below `checkouts.roots` becomes a stand without roles, parked after `idleAfterSeconds` (default 43200) of no source change and no run in its tree, removing its `recoverablePaths` (default `node_modules`).
  - The root of an installed stand stays that stand's, a checkout a service unit of the node runs from (`WorkingDirectory=`, `Exec…=`) is left to that unit, a project in `permanentServices.projects` is never parked, and a walk past 4096 directories is refused with `policy-unreadable`.
  - A checkout's idle time also counts from its recoverable directories, so a fresh install is not removed at the next sweep.
- Thaw a parked stand in `devkit dev up` and `restart`: when the stand's tree has lost `node_modules` to a park, its wake install and build run first under the stand's lock, the wake is recorded, and one line says so ([dev-stands.md](../../docs/architecture/dev-stands.md#safe-stopping-starting-and-disk-cleanup)).

### Changed

- Upgrade the bundled pins to `stitchkit@0.147.0` and `stitchkit-tui@0.5.21`.
- Refuse a park while any process works in the stand's tree, not only an admitted run ([dev-stands.md](../../docs/architecture/dev-stands.md#states-and-transitions)).
  - The park reads `/proc/<pid>/cwd` and `/proc/<pid>/exe` before stopping the roles, skipping its own process, its ancestors and the stand's own roles, and again after they stop; a process there is `stand-active-run`, naming up to five, and an unreadable one is `activity-unavailable`.
- Run a wake's install and build as the owner of the stand's root, with that account's `HOME` and without root's Bun and cache variables, when root wakes it, so a wake no longer leaves root-owned `node_modules` in another account's tree.
- Keep one Go toolchain per node: root's cache is the machine copy `/var/cache/stitchdevkit/go-toolchain` (mode 755), which every other account runs before unpacking a private one ([traffic-switch.md](../../docs/architecture/traffic-switch.md#toolchain)).
  - The node gate prepares the machine copy as root before handing its stages to the gate account; a refusal is printed and the run goes on.
  - Each account keeps its own Go build cache (`go-work`, mode 700), since Go links cached objects unchecked; the shared part is the toolchain itself, about 280 MiB per account.
  - A machine copy an account cannot read is refused with `go-toolchain-cache-unreadable` instead of being passed over for a private duplicate.
  - Root's former cache `go-toolchain-0`, and a toolchain entry an account unpacked in its own `go-toolchain-<uid>` before, are no longer read once the machine copy holds the declared version, and may be removed.

### Fixed

- Recognize engine-owned `.release/systemd/*` unit, timer, and journal files from historical `runtime-manifest/v1` records during release cleanup and rollback.
  - Replaces the strict `ProductionRuntimeManifestSchema` parse in `readManifestTargets` (`engine/stages/cleanup/registered-worktree.ts`) with a narrow `runtime-manifest/v1` reader that validates exact `SystemdServiceUnitSchema`/`SystemdTimerUnitSchema` names and fragment/policy digests while ignoring unrelated legacy fields (such as pre-cutover `log.namespace` formats or retired sibling target kinds), preventing false `registered-unsafe` cleanup refusals and `manual-required` rollback exits while preserving refusal on foreign untracked files.
- Reconcile published `productRelease` output digests with verified process bindings when a release keeps `previousBuildAssets` ([managed-application-runtime.md](../../docs/architecture/managed-application-runtime.md#assets-of-the-previous-build)).
  - Adds a shared single-walk `hashOutputWithPreviousBuildAssets` helper (in `engine/output-tree-digest.ts`, preserving DFS `localeCompare` order and reading `.previous-build.json` via `withAnchoredFilePath` + `readBoundedRegularBytes` with `O_NOFOLLOW`, `O_NONBLOCK`, `singleLink: true`, non-empty `files`, raw SHA-256/byte parity, canonical non-overlapping asset declarations, and duplicate/self-inheritance/predecessorless refusals before walking the output) and records `previousBuildAssetDigests` (`{ builtDigest, servedDigest }`, or `{}` when `previousBuildAssets` is declared and zero files were kept) in `.release.json` for affected built outputs and predecessor-anchored copied reused outputs. Keeps `HostAppRow` wire schemas unchanged, keeps `hashOutputTrees` as the served-tree digest for rehearsal, activation, and verification, and keeps `assertPublishedOutputTrees` strictly on `hashOutputTrees` for clean published `deploymentInstall` artifacts.
  - Updates `createHostAppsSnapshotReader` (`resolveProductReleaseOutputDigests`) and `withHostAppProductRelease` to accept reconciled pairs scoped per deployment identity and canonical release root (with non-symlink `lstat` checks on `releases/` and `releases/<sha>`, `AbortSignal` forwarding, and a shared trust boundary with `processActivation.bindings`). Adds a bounded compatibility fallback for retained `0.317.0`–`0.318.1` releases lacking `previousBuildAssetDigests` (scheduled for removal in the first release after `2027-02-01`) with post-read-confirmed, path-prefixed stat-fingerprint caching per reader instance, degrading only the affected row(s) fail-closed on any corrupt, symlinked, hardlinked, escaped, or mismatched record.
  - Rejects non-canonical `previousBuildAssets` paths, overlapping declarations, and `.previous-build.json` collisions against normalized `runtimeStatePaths` or any process's `executable` in project validation; picks the longest enclosing output for both keeping and withdrawing; validates manifests before writing; preserves valid POSIX inherited filenames (including leading/trailing whitespace and backslashes); skips `keepPreviousBuildAssetsOfRelease` when `deploymentInstall` is set; and withdraws earlier inheritance (and orphaned manifests) on own built outputs before hashing during build finalization outside `deploymentInstall`.
- Bound and rotate macOS `devkit process` logs under `logs/process/<name>.log` in place at 16 MiB while preserving the inode and fresh whole-line tail ([quick-run.md](../../docs/architecture/quick-run.md#macos-process-log-rotation)).
  - Adds `supervisor/launchd-log-rotation.ts` (shared with `boundNodeUpdateLog`), streaming up to 16 MiB of prior bytes into `0o600` `.log.1`..`.log.3` backups and keeping 256 KiB of whole lines under a non-blocking advisory `flock`, skipping symlinks, hardlinks, and non-regular files.
  - Runs during scheduled `devkit update` (`apply` mode, including while held or unbound, best-effort), `node-log-rotate` on `launchd` hosts, and `devkit process run`/`restart`; backfills `devkit process logs` tails across `.log.1`..`.log.3`; removes `<name>.log*` and numbered backups on `devkit process delete`.
- Report a `devkit consumer-update` that leaves a public npm consumer on its installed version as `already at public npm stitchdevkit X`, naming where the version came from, instead of `updated X -> X` ([consumer-adoption.md](../../docs/architecture/consumer-adoption.md)).
  - Without `--version` the target is GitHub's latest public release, an answer GitHub caches for about a minute after a publication, so the line names `--version X.Y.Z` as the way to take a release published since.
  - The dry run says the same, and an update to the version asked for says it is that version.
- Let a heavy run reclaim the scratch its own killed runs left before the node's disk guard refuses it, so one gate stopped by the OOM killer no longer keeps every later gate refused with `run-disk-guard-refused` ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md#a-full-disk-refuses-the-run-and-build-directories-have-a-quota)).
  - `withNodeRunPlace` takes `reclaim`, asked only when the disk is short; the disk is asked again after it and the line of what was swept is printed.
  - `sweepDeadRunScratch` sweeps one prefix's dead runs where `acquireRunScratch` would, without taking a directory.
- Roll back snapshotted manifests, lockfiles, archive, and receipt on failure in `devkit preview add` and `devkit preview retire`, removing stale or retired archives and receipts only after installation succeeds ([dev-delivery.md](../../docs/architecture/dev-delivery.md#a-family-package-from-a-working-tree-in-a-consumer)).
  - Preserves surrounding JSON formatting when unpinning `overrides.<name>` via `jsonc-parser` `modify`/`applyEdits`, requires explicit `--version` when `declaredSpecs` omits a pointing manifest or a preview receipt is unreadable, verifies DevKit preview installations upward from each declaring manifest for isolated linkers, and accepts intact `publishDevSdk` prereleases (`X.Y.Z-dev.s<12hex>`) whose base version meets SDK pins and peer ranges (`programStitchkitRefusal` checks base `X.Y.Z` compatibility during build-failure diagnosis without reading `.devkit/previews/`, while release guards enforce receipt integrity).
  - `devkit consumer-update` handles `backedUpVersion: null` without refusing a downgrade, recovers invalid or missing-`node_modules` DevKit previews when returning to npm, skips the `already at public npm` note while retiring a same-version preview or cleaning legacy DevKit markers, strips `overrides.stitchdevkit` across every install root (including override-only standalone roots), and removes retired `.devkit/dev-tarballs/` and `.git/info/exclude` entries only after verification.
- Keep `catalog:` declarations when `devkit preview retire <name> --version <version>` returns a previewed package to npm ([dev-delivery.md](../../docs/architecture/dev-delivery.md#a-family-package-from-a-working-tree-in-a-consumer)).
  - The catalog entry of the manifest's install boundary takes the version in its range form: `^0.146.0` becomes `^0.147.0`, an exact version stays exact; `catalog:<name>` and `catalog:default` are served by their own catalog.
  - A range that names no single version is refused with `package-preview-retire-catalog-range`, and a version below the one the catalog names with `package-preview-retire-downgrade`, before anything is written.
- Stop the resident node read service from walking every observed worktree on each 30-second subscription renewal ([node-control-plane.md](../../docs/architecture/node-control-plane.md)).
  - A worktree is watched once however many subscriptions read it, and its watch is kept 60 seconds after the last one closes, so a renewal only reads the summary; on a node whose panel held eight trees open, the walks had cost a third of a core with nothing changing.
  - A walk asks `git check-ignore` once per level of the tree instead of once per directory.
- Remove the `dotenv` runtime dependency from `stitchdevkit` by replacing its single redaction-only call with a built-in linear-time tolerant extractor ([release-engine.md](../../docs/architecture/release-engine.md#the-private-files-grammar)).
  - `readEnvironmentFileValues` decodes lossy UTF-8, skips malformed lines, retains duplicate keys, handles single/double/backtick quotes without letting an unclosed quote swallow a following assignment, emits unique newline-only, fully unescaped, and raw double-quoted variants (plus raw/unescaped quote escapes for single/backtick quotes and the unquoted line on same-line trailing text), and emits both pre-`#` and inline-`#` forms when `#` has no preceding horizontal whitespace; `releaseRedactionValues` groups entries into collision-free layers and still redacts node-issued database credentials when the file is empty or absent while `environmentRead` is `false`.
- Print complete `--help` output (exit `0` on stdout) for `devkit quality stamp` and `devkit-quality stamp`, listing `--participant`, `--participant-policy`, and `--project`.
  - Documents accepted `key=value` and JSON object formats, rejection of supplied `at`, the single-document limit, and separation from `--created`/`--completed`.
- Refuse a valueless switch immediately after a value-taking flag in `devkit quality` argument parsing instead of consuming it as the flag's value.
  - `parseArguments` rejects `<flag> <switch>` (for example `devkit quality stamp --participant --help`) with exit code `2` and `<flag> requires a value`, leaving target files untouched.
  - Adds `--raw-artifact-registry` to the flag registry so `devkit quality backlog --raw-artifact-registry <file>` binds the option instead of passing it as positional paths.

## 0.318.1 — 2026-12-17

Reads the node environment file on a previewed StitchKit whose file reader takes the path apart, and previews a package from its archive.

### Added

- Preview a family package from an archive its owner handed over: `devkit preview add <archive.tgz> [project-root] [--sha256 <hex>] [--confirm]` ([dev-delivery.md](../../docs/architecture/dev-delivery.md#previews-of-other-family-packages)).
  - The archive's own manifest names the package, the bytes are checked against `--sha256` first, and nothing of the consumer is written before both are proved (`package-preview-archive-mismatch`, `package-preview-archive-unreadable`).
  - The receipt keeps `package-preview/v1` and records `source: { "kind": "archive" }` for such a preview; a tree's source stays `{ commit, dirty }`.
  - A member that takes the package through the workspace catalog gets `"catalog:"` back from `retire`.

### Fixed

- Read the private environment file and environment payloads with either shape of `stitchkit/env/file`, so a release on a StitchKit previewed from its tree no longer fails its runtime admission with `TypeError: The "path" property must be of type string, got object`.
  - The published shape is `readEnvFile({ path, required })`; the previewed one is `readEnvFile(path, { required })` answering `{ values }`, with `parseEnvFileText` beside it. A preview pins DevKit's own StitchKit too.
  - On the later shape a payload is parsed as text, after the same 256 KiB bound and UTF-8 decoding a file gets, and is no longer written to a scratch file first; refusals keep their `environment-content-*` codes and name the line, never the value.

## 0.318.0 — 2026-12-17

Reads the node environment file with the StitchKit grammar against the project declaration, rebuilds stale outputs, and adds single-instance roles.

### ⚠️ Breaking changes

**Who must act:** Projects on a StitchKit older than `0.145.2`, projects whose node environment file holds a line the `stitchkit/env` grammar refuses or systemd reads differently, files that set `DEVKIT_RELEASE_*` or `DEVKIT_TRAFFIC_SWITCH_ADDRESS`, and strict readers of `devkit preview --json`.

- Read the private environment file with `readEnvFile` from `stitchkit/env/file` everywhere, so a line it refuses stops a release before anything moves, named by file and line and never by value ([breaking changes register](./CONSUMER_BREAKING_CHANGES.md), [release-engine.md](../../docs/architecture/release-engine.md)).
  - Covers release admission, `devkit env`, `devkit setup --env-file`, install payloads and launchd.
  - `PASSWORD=ab#cd` is refused; `PASSWORD='ab#cd'` is read whole.
  - Before a release switches, a systemd supervisor asks systemd how it reads the file and refuses a variable it reads otherwise than the application (`environment-file-read-differently`); `devkit env set` writes only forms both read alike (`env-value-unrepresentable`).
- Raise the StitchKit floor of entrypoints that bundle `stitchdevkit/release` to `>=0.145.2 <1`, which supplies `stitchkit/env/file`; an older one is refused with `runtime-program-stitchkit-unsupported`.
- Refuse `DEVKIT_RELEASE_*` and `DEVKIT_TRAFFIC_SWITCH_ADDRESS` in the private file, because systemd lets `EnvironmentFile=` override `Environment=` and the node's value could lose.
- Add `installInput` to an active trial in `devkit preview --json` (`devkit-preview/v2`).

### Added

- Read `env.variables` of the project's `project.json` as its one list of variables, and refuse before a switch a required variable that is absent or empty, or a value without its declared shape, by name (`environment-declaration-unmet`) ([release-engine.md](../../docs/architecture/release-engine.md)).
  - `devkit env` and `devkit setup` read the same list; names the node supplies itself (`deploymentSuppliedEnvironmentNames`) are never asked of the file.
  - A project without `project.json` keeps `environmentNames.required` and `app.env`.
- Check in `devkit doctor` that `.env.example` names exactly the declared variables (`env-example`, blocking).
- Accept `singleInstance` (`true` or `{ maxPauseMs }`) on every `defineApp` role preset and in `environments.<env>.roles.<id>`, so a role that holds an `exclusiveResource` releases `zero-downtime` by a bounded pause at the node's switch ([managed-application-runtime.md](../../docs/architecture/managed-application-runtime.md)).
  - `explain` shows the role as `trafficSwitching.roles[].mode: 'pause'` with its `maxPauseMs`; a role behind no route, such as a `bunWorker`, is still refused under `zero-downtime`.
- Accept `summaryPolicy: 'required' | 'optional'` in `defineApp`, expanded to `productRelease.unit.summaryPolicy` and shown by `explain`.
- Remove the maintenance backups no rollback can use once a release is verified, through the optional capability method `retainBackups(context, { keep })` and `createPostgresMaintenance().retainBackups` ([DATABASE_MAINTENANCE.md](./release/DATABASE_MAINTENANCE.md)).
  - Keeps the release itself, its production predecessor and every release whose window is not `exited` or `recovered`; never touches an unpublished dump, a `.partial`, another database's backup or a name the adapter does not write.
  - Records `backupRetention` on the window and prints each failure as `⚠ database backup retention: …` without failing the release; a project adds `retainBackups: postgres.retainBackups` to its maintenance capability.

### Changed

- Name the archive of an active trial as an install input in `devkit preview try` and `devkit preview <checkout>`: `the archive .devkit/trials/<file>.tgz is an install input: carry it wherever this checkout installs (a remote stand, a container, CI)` ([dev-delivery.md](../../docs/architecture/dev-delivery.md)).
- Name the remedy in the refusal of a process that holds an exclusive resource under `zero-downtime`: declare `singleInstance` on its role, or release it disruptive.
- Exempt a package's env module (`src/env.ts`, `src/env/**`) from `noProcessEnv` in the Biome preset.
- Upgrade the bundled pin to `stitchkit@0.145.2`.

### Fixed

- Rebuild a component a selective release would reuse when the node's environment file changed since its outputs were built in place, so a `next build` bundle no longer keeps serving the `NEXT_PUBLIC_*` values of the old file after a release that touched no frontend path ([selective-publication.md](../../docs/architecture/selective-publication.md#the-environment-file-a-reused-output-was-built-with)).
  - Records the SHA-256 of the environment file each output was built with (`absent` for no file, `not-linked` for a build without the link) as optional `outputEnvironmentFiles` in release metadata and the serving composition; a reused output keeps the record of its build, and a candidate whose file changed while it built is refused.
  - Reads the file's state on the node with the serving composition, prints `→ environment file <path> changed since the build of <component> that would be reused: rebuilding it`, and names each such component in the plan's optional `environmentFileRebuilds`. An explicit `--component` set keeps the component serving and says how to rebuild it.
  - Rebuilds once a component whose serving release has no record when the project builds in place; outputs built without the link, and portable-artifact projects, are never rebuilt for the file.
  - Covers the environment file in the digest of the build environment a prewarmed candidate is resumed under, so a prewarm built before the file changed is prepared again, naming the file.
  - Adds `serving-composition-environment-unreadable` for a file that exists on the node and cannot be read.

## 0.317.1 — 2026-12-17

Stops counting a slow but successful availability answer as downtime.

### Fixed

- Record an HTTP availability request that misses its deadline but still gets a ready answer as a slow `ready` sample, not an outage, so a release whose service only answered late no longer prints `interruption at most …` ([release-observation.md](../../docs/architecture/release-observation.md#availability)).
  - `httpAvailabilityMeasurement` keeps a request running past `requestTimeoutMs` up to `answerBoundMs` (ten sample intervals within `timeoutMs` when not named); a refused or reset connection, a wrong status or body, or no answer within the bound stays an outage, named `no answer within <bound>ms (TimeoutError)`.
  - Adds optional `slow: { answerMs, deadlineMs }` to a `ready` verdict and sample and optional `slowAnswers: { samples, slowestAnswerMs, deadlineMs }` to measured evidence, counted among `readySamples` and absent when there were none, so older receipts and readers are unaffected.
  - Prints slow answers apart from outages: `no interruption observed · 3 slow answer(s), slowest 4.5s over a 2.5s deadline`.
  - Adds optional `sampleTimeoutMs` to `ReleaseAvailabilityPolicy` and hands each sample `{ signal }`; the observer never overlaps samples, aborts a sample it stops waiting for, and lets the sample in flight finish before `stop` takes the last one.

## 0.317.0 — 2026-12-16

Adds traffic-switch injection, vhost recognition, initial-release recovery, one trial command for every family package, and Next.js skew protection.

### ⚠️ Breaking changes

**Who must act:** Callers of `useDevSdkInConsumer` or `restoreDevSdkInConsumer` from `stitchdevkit/dev-sdk`, readers of `devkit preview --json`, and custom process supervisors that implement `readRuntimeLogSince`.

- Remove `useDevSdkInConsumer`, `restoreDevSdkInConsumer` and their backup contract from `stitchdevkit/dev-sdk`; a library tree reaches a consumer through `devkit preview try` instead ([breaking changes register](./CONSUMER_BREAKING_CHANGES.md), [dev-delivery.md](../../docs/architecture/dev-delivery.md)).
  - `publishDevSdk`, `inspectDevSdkStatus` and `clearDevSdk` stay: their archive and SHA-256 are what `devkit preview try <archive> --sha256 <hex>` installs.
  - The release guard no longer reads `.devkit/dev-sdk-restore-*.json`, which nothing writes any more.
- Raise `devkit preview --json` to `devkit-preview/v2`, which adds `trials` beside `previews`.
- Replace `readRuntimeLogSince` of a process supervisor with `scanRuntimeLogSince`, which hands the log after a cursor to a visitor page by page ([breaking changes register](./CONSUMER_BREAKING_CHANGES.md)).

### Added

- Keep the static assets of the previous build serving for one more build, so a page loaded before a release still gets the `/_next/static` chunks of the build that rendered it instead of a 404 and a full reload ([managed-application-runtime.md](../../docs/architecture/managed-application-runtime.md)).
  - A process declares `previousBuildAssets` (directories inside its `outputs`); `nextAppRole` declares `<dir>/.next/static` (`<dir>/.next/standalone/.next/static` for `standalone`) by default, and `previousBuildAssets: []` keeps nothing.
  - While preparing a release that builds the output, copies the files the serving release's own build had there and the new build lacks, and lists them with their SHA-256 in `<directory>.previous-build.json`; the release after it takes only that build's own files, never a chain.
  - The kept files are part of the output tree the rehearsal receipt, activation and verification hash; a product publication's digest is taken before them. Scheduled roles refuse the field.
- Add `devkit preview try` and `devkit preview restore`, one trial of any family package's working tree in a consumer, DevKit included, that never enters the consumer's commits and gives every manifest and lockfile back byte for byte ([dev-delivery.md](../../docs/architecture/dev-delivery.md)).
  - Packs the tree, or takes an archive its owner built, checked against `--sha256`; points only the manifests that declare the package at it, writes no `overrides`, so DevKit keeps its own copy, and excludes `.devkit/trials/` from Git.
  - Refuses releases while a trial stands (`release-package-trial-refused`) and a second package over a first (`package-trial-busy`); `bun run dev:deliver --consumer` runs the same mechanism (`consumer-trial/core.ts`).
- Add `restampArchiveVersion` to `stitchdevkit/dev-sdk`, which packs a library's archive again under its dev version (`formatDevSdkVersion`) without running its scripts, so each family library stops keeping its own copy.
- Inject `DEVKIT_TRAFFIC_SWITCH_ADDRESS` (`TRAFFIC_SWITCH_ADDRESS_ENV`) with the node's declared `traffic-switch.json` `listen` address into every managed systemd service unit — canonical, standby, and scheduled — via `Environment=` ([traffic-switch.md](../../docs/architecture/traffic-switch.md), [availability-and-switching-policy.md](../../docs/architecture/availability-and-switching-policy.md)).
  - Resolves `traffic-switch.json` beside `nodeProfileFile` during release admission and current-release verification (`withResolvedNodeTrafficSwitchAddress`), failing closed when the file is unreadable and omitting the variable when no switch is declared or no `nodeProfileFile` is supplied. Reserves `DEVKIT_TRAFFIC_SWITCH_ADDRESS` against hardcoded process `environment` declarations and marks it node-managed in `launch-diff`.
- Recognize verified ungranted project-owned nginx virtual hosts behind `devkit-switch` across `routesThroughSwitch`, `explain --node`, `apps doctor`, and `apps` snapshots, and add opt-in `deployment-traffic-read/v2` ([traffic-switch.md](../../docs/architecture/traffic-switch.md), [managed-application-runtime.md](../../docs/architecture/managed-application-runtime.md)).
  - Keeps `routes.json` authoritative for every registered or domain-granted route, and inspects effective `nginx -T` output fail-closed for ungranted project-owned routes (exact case-insensitive `server_name`, HTTP-to-HTTPS redirect-only server exclusion, explicit prefix locations for non-root routes, `location /` or clean `try_files ... @named` coverage for root, `^~` and named-location overlap checks, direct or single-server `upstream` origin resolution, exact `proxy_pass` URI prefix preservation without internal `rewrite`, innermost `proxy_http_version 1.1`, and nginx `proxy_set_header Host` inheritance).
  - Keeps the default `apps deployment-traffic` `deployment-traffic-read/v1` schema unchanged for older callers (with verified project-owned routes now also included in `routesThroughSwitch`), adds `--trafficSchema deployment-traffic-read/v2` returning `routeWriters`, `hasNodeRouteGrants`, and `devBuild` (`null` when `dev-build.json` is unreadable), and falls back to `v1` when an older node exits 2 reporting an unknown `--trafficSchema` option.
  - Updates `traffic-switch-routes-not-behind-switch` and `explain --node` to name the nginx switchover step for project-owned routes (and report `restarts-direct` instead of `puts-routes-behind-switch` on `disruptive` releases when all unrouted routes are project-owned).
- Add the step-by-step traffic switch migration playbook covering project-owned nginx vhosts, sibling `stage` rehearsal on the same node, role-to-role calls, gate attestation, and availability measurement ([traffic-switch-migration-playbook.md](../../docs/architecture/traffic-switch-migration-playbook.md)).
- Build and reconcile declared `devkit-switch` binaries in `dev:deliver` and document end-to-end production release from a working tree ([dev-delivery.md](../../docs/architecture/dev-delivery.md), [traffic-switch.md](../../docs/architecture/traffic-switch.md)).
  - Probes the target Linux node's architecture and `/etc/stitchdevkit/traffic-switch.json` presence, compiles `devkit-switch-<version>-linux-<arch>` from `traffic-switch/` once per architecture per run via the pinned Go toolchain, transfers and passes it to `apps-install` (`--traffic-switch-asset` / `--traffic-switch-sha256`) for both `--local` and `--ssh`, and fails with `dev-delivery-traffic-switch-failed` or `dev-restore-traffic-switch-failed` when the reconciled switch refuses, drifts, reports the wrong version, or leaves undeclared files behind after `dev:restore`.
  - Updates `traffic-switch-not-installed` refusals (in `explain --node` via `deployment-traffic-read/v2` `devBuild`, on-node in `systemd-switch-handoff`, and in the `first-host` `traffic-switch` check) to direct nodes running a working-tree dev build to `bun run dev:deliver` instead of `devkit update`, reading the node once through `nodeTrafficSwitchInstallAction`; an unreadable `dev-build.json` names both ways and `devkit status` instead of defaulting to `devkit update`.
  - Adds the end-to-end working-tree production release recipe to `dev-delivery.md` (commit-ready `--preview`, `traffic-switch.json`, `dev:deliver --allow-production`, `explain --node`, deploy, iteration, and returning via `devkit consumer-update` and `dev:restore`).
- Add `--dry-run` previews to `deployment-retire` and `observation-journal-reseal` that write nothing ([release-observation.md](../../docs/architecture/release-observation.md)).
  - `deployment-retire --dry-run` names the catalog entry and units the retirement stops, the runtime root and whether it is on disk, the routes it forgets, the ports it releases, whether the node still follows the journal, and any receipt already written; `observation-journal-reseal --dry-run` names the cursor it would seal through and the cursor it would follow from.

### Changed

- Upgrade the bundled pins to `stitchkit@0.145.1`, `stitchkit-tui@0.5.19`, `@stitchwire/client@0.37.1` and `oxc-parser@0.163.0`.
- Count an nginx `server` block that only redirects as serving nothing, with or without TLS, so a second name sent to the primary one over HTTPS (`www` to the bare domain) no longer keeps a project-owned route outside the switch; a route still needs one domain that serves ([traffic-switch.md](../../docs/architecture/traffic-switch.md)).
- Run the first `zero-downtime` release onto a node whose answering switch the front proxy still bypasses as one restart instead of refusing it, so services register in the switch without a temporary `disruptive` declaration ([traffic-switch.md](../../docs/architecture/traffic-switch.md), [traffic-switch-migration-playbook.md](../../docs/architecture/traffic-switch-migration-playbook.md)).
  - Asks the supervisor once before availability is measured (`routesBypassSwitch`, `settleSwitchBootstrap`); a reason makes activation, its plan, the availability label and automatic recovery `disruptive`, and is printed as `⚠ zero-downtime release restarts once: …` with the nginx step that follows.
  - `explain --node` reports `restarts-direct` (project-owned routes) or `puts-routes-behind-switch` (node-managed routes) with an optional `trafficSwitching.detail`; `traffic-switch-routes-not-behind-switch` is kept for the state where the switch already holds the services and only the project's vhost is left.
  - Activation options that switch to `disruptive` (database maintenance included) now set the plan's `targetBindingStrategy` with the project's, which the options schema requires to agree.
- Clarify `devkit setup --help` step 4 (`deploy`) for `productRelease` and serve it without a release declaration ([traffic-switch-migration-playbook.md](../../docs/architecture/traffic-switch-migration-playbook.md), [devkit-cli.md](../../docs/architecture/devkit-cli.md)).
  - States that step 4 runs target gates, build, activate, and verify, and that repositories using `productRelease` must run `devkit verify --gate .` first; dispatches `--help` / `-h` in `devkit setup` before requiring a release declaration in `cwd`.
- Replace five remaining user-facing `devkit-verify --gate` hints and usage lines with `devkit verify --gate` ([devkit-cli.md](../../docs/architecture/devkit-cli.md)).
  - Updates `release-gate-unproven` and `deploy prepare --help` in `deployment/candidate.ts`, `deployUsage` in `transports/schemas.ts`, the missing-notes refusal in `product/product-changelog.ts`, and `application-state-root-missing` in `application-state-root.ts` (matching the removed standalone bin name since `0.310.0`).

### Fixed

- Stop recording the old Next.js process as a `terminal-failure` when a release stops it: `nextAppRole` declares `successExitCodes: [130, 143]`, rendered as `SuccessExitStatus=130 143` ([managed-application-runtime.md](../../docs/architecture/managed-application-runtime.md)).
  - Any role and low-level systemd binding may declare its own `successExitCodes`; any other exit code is still a failure, and scheduled roles refuse the field.
- Hold a paused single-instance role's pause only around its own stop, start and readiness in a zero-downtime release that also overlaps other roles ([traffic-switch.md](../../docs/architecture/traffic-switch.md), [release-engine.md](../../docs/architecture/release-engine.md)).
  - Units are written and `daemon-reload` runs while the previous units still serve; overlapping roles stop before the pause and start after it, and a role the paused one depends on stops after it restarted. On the native switch stand the pause fell from 1250 ms to 421 ms.
- Ask the traffic switch's control socket under `node.targetRoot` when its layout is resolved against another root, instead of the switch the machine itself runs ([traffic-switch.md](../../docs/architecture/traffic-switch.md)).
  - `first-host` and installs under an isolated root no longer read the live switch; rendered units keep naming the runtime socket `/run/devkit-switch/control.sock`.
- Fix a release whose application logs more than 1 MiB between activation and verification failing `verify` with `host-command-output-budget-exceeded` after it activated and served ([host-apps-operator.md](../../docs/architecture/host-apps-operator.md)).
  - The runtime error gate reads the journal window in pages of whole entries up to the moment it began, halving a page over the budget, and stops at the first match; failed-role tails come from the same reading.
  - `scanRuntimeLogSince` and the driver's `scanJournalSince` replace `readRuntimeLogSince` and `readJournalSince`.
- Fix `devkit preview retire` requiring `--version` and pinning an exact version over the range a manifest held: without `--version` it gives back the spec each manifest held before the first preview (`declaredSpecs` in the receipt).
- Fix `bun run dev:status --consumer <dir>` answering an empty `results`: it reports the trials and previews each consumer holds.
- Fix the fresh verification of a release that restarted once instead of moving through the switch refusing it as `Verification plan differs from the activated process plan` after it had activated and served.
  - Verification judges the plan as it was activated; only a difference in `targetBindingStrategy` toward `disruptive` is taken as that plan.
  - A release whose fresh verification fails now names `devkit deploy verify` (with `-e` outside production) instead of `devkit rollback`, under the code `fresh-verification-failed`.
- Fix a deployment removed by hand holding the node release journal behind a reseal that cannot succeed ([release-observation.md](../../docs/architecture/release-observation.md)).
  - When the node has read a source's journal and both its catalog entry and its runtime root are gone, the `unavailable` page now carries `retireCommand` (`deployment-retire … --reason runtime-root-removed`) instead of `repairCommand`, and `observation-journal-reseal` refuses it with `deployment-removed` naming the same command; a first attempt whose root was never made and a root that cannot be read are not treated as removed.
  - `observation-journal-reseal` refuses a deployment the node no longer follows because it was retired (`source-not-followed`) instead of resealing it.
  - `retireCommand` now names a concrete `--reason` (`runtime-root-removed` or `retirement-not-completed`) in place of the `<why>` placeholder, so it runs on the node as written.
- Stop suggesting `Next: devkit rollback` when a failed release leaves or restores the previous generation serving ([release-engine.md](../../docs/architecture/release-engine.md)).
  - Checks structured recovery and activation fields in `formatReleaseResult` (`recovery === 'rolled-back'`, `processActivation.servingGeneration === 'previous'` without `manual-required`/`unavailable` or possible database mutation, or `recovery === 'not-needed'` before any candidate started or on `activate` with no `processActivation`), suggesting `devkit deploy` (with `-e <env>` outside `production`, or a specific non-rollback refusal command) instead of `devkit rollback`.
- Fix mixed overlap and single-instance releases holding the single-instance pause until overlap roles finish switching and draining ([traffic-switch.md](../../docs/architecture/traffic-switch.md)).
  - Resumes paused single-instance roles before moving overlap roles back to canonical ports (and before restoring overlap traffic on rollback) in `runOverlapSwitchHandoff`, preventing deadlocks when an overlap role's health check or draining in-flight requests call a paused role through `devkit-switch`; best-effort re-pauses single-instance roles before rollback stops target units if the subsequent overlap switch fails, and runs `forceResumeRemaining` in `finally` if recovery exits before `restoreTraffic`.
- Fix `devkit update` skipping a newly declared, diverged, or removed traffic switch when the Linux node already runs the latest signed GitHub release ([traffic-switch.md](../../docs/architecture/traffic-switch.md)).
  - Compares `/etc/stitchdevkit/traffic-switch.json` against the installed binary digest, rendered systemd units, and socket activation state; in `--check` mode reports `available` without writing, and in apply mode downloads only `devkit-switch-<version>-linux-<arch>` when the binary is absent or differs (or skips downloading when only updating units, starting inactive sockets, or removing an undeclared switch) and calls `applyTrafficSwitchNode` without reinstalling the DevKit archive, surfacing refusals as `node-update-traffic-switch-failed: <code>` while returning `current` untouched when nothing is declared or installed.
- Fix declared node renames (`renameNodeFrom`) leaving `routes.logging.nodeId` and `runtime/log-generations/` bound to the previous node ID ([node-owned-logging.md](../../docs/architecture/node-owned-logging.md)).
  - Validates every ledger before mutating `node-identity.json` (including catch-up runs where `node-identity.json` already holds the new ID with `renameNodeFrom` in `previousNodeIds`), rewrites `writerRevision` (`nginx-<from>` to `nginx-<to>`) on project route-log ledgers, moves the shared security ledger (`nginx-security-<from>` to `nginx-security-<to>`), updates `configDigest` (from `routes.logging` for shared security and from verified `nginx -T` on `targetRoot === '/'` for project sources), leaves non-nginx runtime ledgers untouched, updates `routes.logging.nodeId` in the same switch, and rolls back on mid-batch write or switch failures.
- Fix concurrent `runShardedBunTest` shards splicing `stdout` and `stderr` writes mid-line when `bun test` emits a banner and trailing newline in separate writes.
  - Buffers each shard's `stdout` and `stderr` to newline boundaries when `shardCount > 1` (bounded at 1 MiB per unterminated line, flushing trailing unterminated bytes after all shards settle), while keeping single-shard runs streaming raw chunks directly.
- Fix failed first releases blocking subsequent `deploy` attempts with a raw `[eval]` stack trace and recommending `devkit rollback` when no predecessor exists ([release-engine.md](../../docs/architecture/release-engine.md)).
  - Adds strict `isUnsettledInitialRelease` detection, returns structured `ServingCompositionRefusal` codes without script stack traces (reading the last non-empty `stderr` line and mapping `serving-composition-unsettled` / `serving-composition-invalid` to `Next: devkit releases`), names the actual non-production environment in identity errors, and suggests `devkit deploy` (with `-e <env>` when non-production) instead of `devkit rollback` when `previousSha` is `null` (added as an optional field on `ReleaseCommandResultSchema`).
  - Adds two-phase `recoverInitial` support to `createSystemdSupervisor` (never stopping any unit when an active unit cannot be proved to belong to the failed generation), moves `assertMaintenanceAdmission` ahead of `assertServingComposition`, and clears leftover unsettled initial releases at the end of `admitRelease` for `auto` and `bootstrap` runs (failing closed with `ServingCompositionRefusal` if recovery is refused).
- Fix `candidate-unhealthy` traffic-switch failures hiding the crashing unit's exit status, restart count, and log inspection path ([traffic-switch.md](../../docs/architecture/traffic-switch.md)).
  - Observes `ExecMainCode` (POSIX `si_code`), `ExecMainStatus`, and `Result` in `observeSystemdUnit`, enriches `TrafficSwitchRefusal` across all five switch health-check call sites before rollback without duplicating messages in `describeFailure`, supports reading `<unit>-standby.service` logs inside the canonical unit's managed journal namespace, captures redacted standby journal tails before `cleanupCandidate`, prints and attaches redacted `failedRoleLogs` on `activate` failures (`reportStageFailureLogs`, redacting `privateEnvironment`, `nodeIssuedDatabase`, and URL credentials), and traverses `AggregateError.errors` safely via `causeTree`.

## 0.316.0 — 2026-12-16

Removes legacy PM2 bridges and retired manifest reads, adds defineApp multi-env parity and Prisma squashed history, and fixes Bun stream flushing.

### ⚠️ Breaking changes

**Who must act:** Nodes still carrying legacy `0.309.x` PM2 host state or running `0.313.x` node-plane manifests that still declare retired `node-publications-read`.

- Remove the last one-way PM2 migration bridges and legacy `0.309.x` host-state compatibility (`retirePredecessorPm2Processes`, `doctor-pm2-migration`, legacy PM2 profile/catalog/manifest/operation-store shims) and zero `test/pm2-ratchet.json` ([breaking changes register](./CONSUMER_BREAKING_CHANGES.md), [systemd-migration.md](../../docs/architecture/systemd-migration.md)).
  - Removes `supervisor-handoff.ts`, `supervisor-handoff-wire.ts`, `activation-supervisor.ts`, `doctor-pm2-migration.ts`, `legacy-pm2-profile.ts`, `legacy-pm2-catalog.ts`, `legacy-pm2-manifest.ts`, legacy `SealedReleaseProcessSchema` fields, and legacy PM2 operation quarantine paths now that every fleet host runs under `systemd` or `launchd`.
- Drop the retired `node-publications-read` compatibility strip from node-plane manifest reading ([breaking changes register](./CONSUMER_BREAKING_CHANGES.md), [node-control-plane.md](../../docs/architecture/node-control-plane.md)).
  - `parseNodePlaneManifest` and `NodePlaneManifestSchema` now validate `residentRead.operations` strictly against active `NodeResidentReadOperation` values without silently stripping `node-publications-read` from `<= 0.312.x` manifests.

### Added

- Add `squashedMigrations` support to the Prisma migration adapter (`PrismaMigrationAdapterConfig`, `explain`, and `check`) so repositories with squashed initial migrations reconcile cleanly against live databases ([migration-safety.md](../../docs/architecture/migration-safety.md)).
  - Distinguishes squashed baseline entries from genuinely missing or diverged migration rows during pre-deploy inspection, verification, and release explain output.
- Expand `defineApp` to full parity for multi-environment deployments, static site parts, epoch context configuration, and release retention policies ([managed-deployment.md](../../docs/architecture/managed-deployment.md), [static-site-release.md](../../docs/architecture/static-site-release.md), [epochs.md](../../docs/architecture/epochs.md)).
  - Adds typed `environments`, static `parts`, `epochs`, and `retention` declarations to `defineApp` and propagates `targetEnvironment` and per-environment `artifactRoot` separation through generated runners and `--env` CLI dispatch.
- Check `getfacl` and `setfacl` availability in `preflight` before entering `activate` whenever deployment ACL management is required ([release-engine.md](../../docs/architecture/release-engine.md)).
  - Fails fast with an actionable `acl` package diagnostic before stopping or switching any live service, while skipping the check on targets that do not manage deployment ACLs.

### Changed

- Exclude compile-time `*.typecheck.*` files from `unused-export` findings on par with `*.test.*`, `*.spec.*`, and `*.bench.*`, while continuing to count their `import` and `import type` statements as uses ([quality README](./quality/README.md)).

### Fixed

- Fix `flushNodeProcessStreams` truncating piped `stdout`/`stderr` output larger than 64 KiB on Bun `1.4.5` before explicit `process.exit` ([devkit-cli.md](../../docs/architecture/devkit-cli.md)).
  - Tracks per-write callbacks alongside `drain`, `EPIPE`/`ERR_STREAM_DESTROYED`, and `close` on `process.stdout` and `process.stderr` instead of relying on empty `write('', cb)` calls that settle immediately on Bun's fast pipe writer, raises the default drain timeout to `30_000` ms, and preserves non-`EPIPE` stream error propagation.
- Fix `devkit quality policy-profile` resolving consumer-local `node_modules/.bin/biome` when `biome` is not on `PATH` and honoring repository `files`, `vcs`, `css.parser.tailwindDirectives`, and local relative `extends` inside an isolated synthetic profile config ([quality-adoption.md](../../docs/architecture/quality-adoption.md)).
- Fix `devkit doctor` `attestation-untracked` hint when `.devkit/gates.json` is already removed from the index via `git rm --cached` and remains only in `HEAD` ([consumer-accountability.md](../../docs/architecture/consumer-accountability.md)).
  - Distinguishes index-tracked files (`run git rm --cached '...' and ignore it`) from `HEAD`-only removals (`already removed from the index but still in HEAD: commit the removal`).
- Fix `dev:deliver`, `dev:restore`, and `discoverNpmDevkitDeclarations` rewriting published starter template manifests and mutating a consumer checkout during an active `verify` run ([dev-delivery.md](../../docs/architecture/dev-delivery.md)).
  - Excludes standalone manifests shipped inside a publishable workspace package's npm `files` payload (keeping root, workspace members, private-package nested boundaries, negated entries, and canonical root `scripts/release(s)/package.json`) and checks the node run queue before mutating any consumer checkout, refusing with `dev-delivery-active-verify-refused` when a `verify` or `gate` run is active or queued on the same checkout.

## 0.315.0 — 2026-12-15

Discovers dev stands from units, adds Codex actor enrichment with run-progress sidecars, and hardens observation reads and outer-node dev delivery.

### ⚠️ Breaking changes

**Who must act:** Linux nodes with `/etc/stitchdevkit/dev-stands.json` or consumers importing `NODE_DEV_STANDS_POLICY_FILE`, `NodeDevStandsPolicySchema`, or `readNodeDevStandsPolicy`.

- Remove the manual `/etc/stitchdevkit/dev-stands.json` inventory and discover dev stands directly from `[X-StitchDevKit-DevStand]` units and `.passport.json` ([breaking changes register](./CONSUMER_BREAKING_CHANGES.md), [dev-stands.md](../../docs/architecture/dev-stands.md)).
  - Moves optional node-wide `autoPark` and `permanentServices` settings into `/etc/stitchdevkit/dev-stand-parking.json` (`dev-stand-parking/v1`), managed by `devkit node-policy write`, keeping `/etc/stitchdevkit/dev-stand-defaults.json` (`dev-stand-host-defaults/v1`) strictly compatible with `0.314.0` readers.
  - Moves per-stand lifecycle declarations (`permanent`, `recoverablePaths`, `wake`, `activity`) into project declarations (`DevStandDeclarationSchema`, `defineApp`) materialized as `Lifecycle=` in `[X-StitchDevKit-DevStand]`.
  - Removes `NODE_DEV_STANDS_POLICY_FILE`, `NodeDevStandsPolicySchema`, `readNodeDevStandsPolicy`, `policy-withdraw.ts`, and `withdrawnDeclarations`.

### Added

- Enrich `Codex` actors with chat `title` and `model` in `resolveActorAsync()` and persist structured `actor` metadata in `run-progress/v1` ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md)).
  - Reads `state_<N>.sqlite` lazily via `bun:sqlite` in read-only WAL-safe mode over a strict column allowlist (`name`, `model`, `rollout_path`) without touching prompt columns, with bounded 512 KiB tail fallbacks on `session_index.jsonl` and `rollout_path` under `<CODEX_HOME>/sessions`.
  - Writes run actors into dot-sidecar `<progressRoot>/.actors/<id>.json` (`run-progress-actor/v1`), propagates `DEVKIT_RUN_PROGRESS_ACTOR` across child steps, and attaches `actor` onto `NodeRunProgressSchema` for running and finished runs while keeping `<id>.json` and `DEVKIT_RUN_PROGRESS` compatible with `0.314.0`.
- Add `kind: 'process'` to `ManagedBootProbeSchema` and `DeclaredBootProbeSchema` ([managed-application-runtime.md](../../docs/architecture/managed-application-runtime.md), [host-apps-operator.md](../../docs/architecture/host-apps-operator.md)).
  - Defaults non-HTTP `defineApp` roles without `stateExporter` to `kind: 'process'` and checks systemd process liveness for legacy manifests without `stateExporter` while keeping strict fail-closed `application-state` checks for targets declaring `stateExporter`.
- Make `runtimeGeneration` reads inside `NodeReleaseObservationPageSchema` forward-compatible with unknown additive JSON fields ([release-observation.md](../../docs/architecture/release-observation.md)).
  - Preserves unknown additive JSON keys inside `runtimeGeneration`, `bindings`, `observationIdentity`, and `activationSet` on observation read paths (`NodeReleaseObservationPageSchema`, `ResidentNodeReadResponseSchema`, `ResidentNodeReadWireResponseSchema`, `ReleaseVerifiedEventV4Schema`, `ReleaseLifecycleEventSchema`, `projectObservationSourceRecord`, `verifyNodeSourceEvidence`, `processSnapshotEpochStartMs`), verifies `canonicalDigestPure` over the full object, and emits or merges `notice: { kind: 'state-newer-than-reader', unknownKeys }` while keeping write-time schemas strict.

### Changed

- Allow `bun run dev:deliver` on all zone-marked fleet nodes (`inner` and `outer`) by removing `dev-delivery-outer-node-refused` ([dev-delivery.md](../../docs/architecture/dev-delivery.md)).
  - Retains `/etc/stitch/zone` validation (`node-zone-missing`, `node-zone-invalid`, `node-zone-unreadable`), `--allow-production` guardrails on production profiles, reversible `dev:restore`, and outer-node StitchWire isolation (`OuterNodeCallRefusal`).
- Tolerate additive `dev-stand-host-defaults/v1` keys on `readDevStandHostDefaults` while keeping `node-policy` writes strictly compatible with `0.314.0` and failing closed with an upgrade hint on `dev-stand-host-defaults/v2+` ([dev-stands.md](../../docs/architecture/dev-stands.md)).

### Fixed

- Project canonical `reason: 'not-declared'` onto secondary systemd roles of multi-role `defineApp` passports in `host-apps-snapshot/v3` without breaking strict v3 wire compatibility ([host-apps-operator.md](../../docs/architecture/host-apps-operator.md)).
- Fix carry-forward changelog summary merging so unshipped CalVer notes never create two summary paragraphs.
  - Updates `returnVersionNotesToUnreleased` and `resolveNextVersionNotes` when returning notes onto a non-empty `## Unreleased`, and enforces fail-closed `multiple-summary-paragraphs` checks under `summaryPolicy: 'required'`.
- Skip traffic-switch listener routes during port adoption, verify standby systemd unit artifacts in rehearsal receipts and worktree cleanup, and clean up newly installed disabled systemd units during `restoreInstalledUnit`.

## 0.314.0 — 2026-12-14

Records structured actor identity for queued runs across harnesses and renames the shared actor contract from ReleaseActor to Actor.

### ⚠️ Breaking changes

**Who must act:** Consumers importing `ReleaseActor*` symbols, setting `DEVKIT_RELEASE_*` actor environment variables, or strictly parsing `NodeQueueHolder` / `NodeQueueWaiter` payloads.

- Rename the shared initiator contract from `ReleaseActor*` to `Actor*` with no legacy aliases ([breaking changes register](./CONSUMER_BREAKING_CHANGES.md)).
  - Exports renamed across `stitchdevkit/release`, `stitchdevkit/release/artifacts`, `stitchdevkit/release/artifacts/browser`, `stitchdevkit/release/contracts`, and `stitchdevkit/release/publication`: `ReleaseActor` → `Actor`, `ReleaseActorSchema` → `ActorSchema`, `parseReleaseActorSpec` → `parseActorSpec`, `resolveReleaseActor` → `resolveActor`, and `resolveReleaseActorAsync` → `resolveActorAsync`. `ReleaseAttemptNumber` and `ReleaseAttemptNumberSchema` remain release-scoped.
  - Environment overrides renamed from `DEVKIT_RELEASE_ACTOR`, `DEVKIT_RELEASE_HARNESS`, `DEVKIT_RELEASE_MODEL`, `DEVKIT_RELEASE_ADDRESS`, `DEVKIT_RELEASE_TITLE`, and `DEVKIT_RELEASE_HUMAN` to `DEVKIT_ACTOR`, `DEVKIT_ACTOR_HARNESS`, `DEVKIT_ACTOR_MODEL`, `DEVKIT_ACTOR_ADDRESS`, `DEVKIT_ACTOR_TITLE`, and `DEVKIT_ACTOR_HUMAN`.
  - `parseActorSpec` validation errors now use the `actor-invalid:` prefix instead of `release-actor-invalid:`. On-disk JSON keys (`actor`, `operator`) are unchanged.
- Add required `actor: Actor | null` to strict `NodeQueueHolderSchema` and `NodeQueueWaiterSchema` ([shared run admission](../../docs/architecture/shared-run-admission.md)).
  - Upgrade node-queue readers to `0.314.0` before or alongside upgrading nodes whose strict `node-queue` consumers reject unknown keys.

### Added

- Persist structured run actors (`run-actor/v1`) in a sibling `run-places/actor-<id>.json` sidecar beside `run-origin/v1` so `devkit run` records agent harness, model, address and title even outside a multiplexer ([shared run admission](../../docs/architecture/shared-run-admission.md)).
  - Delegates to `resolveActorAsync()` with single-shot lazy memoization per managed run, degrades malformed `DEVKIT_ACTOR` input to `null` instead of blocking run admission, and leaves strict `run-origin/v1` untouched for mixed-version nodes while failing closed on corrupt `run-actor/v1` sidecars.
  - Re-exports `Actor` and `ActorSchema` from `stitchdevkit/release/run-observation` alongside `readNodeQueue` ([release observation](../../docs/architecture/release-observation.md)).

## 0.313.2 — 2026-12-13

Reads systemd journal namespaces in epoch context windows so managed systemd applications report real signatures and days clean.

### Added

- Stream systemd unit logs from declared journal namespaces (`operator.log: { kind: 'journal', namespace }`) and host default journals during `devkit release epoch context` (`node-epoch window`).
  - Reads `journalctl` output through `runFiniteCommand` in constant memory under the epoch `ReadBudget`, supports JSON `ts` fields alongside `time`/`timestamp` and falls back to journald `__REALTIME_TIMESTAMP`, joins multiline stack frames per stream, maps `PRIORITY <= 4` to `err`, treats uncreated/empty namespaces as measured zero (`complete`), and fails closed with PII-safe `journal-unreadable` tokens on real journald failures or budget stops.
  - Preserves honest `journal-source` unavailable reporting in `epoch reset` previews (`previewReset`), since physical file truncation does not clear journald namespaces.

## 0.313.1 — 2026-12-13

Fixes launch-diff reporting false executable and args drift for applications running under the node-managed Bun runtime.

### Fixed

- Fix `devkit launch-diff` reporting false `executable` and `args` drift on `defineApp` and managed applications whose systemd unit omits an explicit `runtime.launcher` and runs under the node-managed Bun binary (`<nodeStateRoot>/runtimes/bun-<version>-<sha12>/bun`).
  - `extractDesiredLaunchDefinitions` now resolves omitted systemd boot launchers to node-managed `bun` with the normalized entrypoint in `args`, and `diffLaunchDefinitions` accepts only bare `bun` or verified node-managed Bun runtime paths while still flagging foreign executables or `args` drift.

## 0.313.0 — 2026-12-13

Adds previews from the tree, fixes the deploy failures and unclear refusals met with 0.312.0, and retires a node read of a registry nothing writes.

### ⚠️ Breaking changes

**Who must act:** Consumers that parse the start time of a development stand.

- Allow `since: null` for a hot stand whose run has no recorded start and no known hot interval. Display an unknown start until the node can supply one ([node contract](../../docs/architecture/node-contract.md)).

### Added

- Verify a dynamic site on a local stand with `devkit site verify --full` and compare two reports with `devkit site compare` ([site verification](../../docs/architecture/site-verification.md)).
  - Follow nested sitemaps, check canonical and language links in server-rendered HTML, compare crawler rules and measure response times and sizes. Resume completed pages only when the build, profile and maps still agree.
- Add `computeSdkContentHash` to `stitchdevkit/dev-sdk`: the `sdkContentHash` of a local SDK build from the files and build inputs the product names.
  - Gives one key for the same content from any root, working directory, file order and key order; a rename, a changed byte or a changed input moves it.
  - Refuses a missing or unreadable file, a path outside the root and a link that leaves it by name (`dev-sdk-source-missing`, `dev-sdk-source-unreadable`, `dev-sdk-unsafe-path`).
- Refuse an export no module imports and no package publishes as `unused-export` ([README](quality/README.md#exports-nobody-imports)).
  - Reads every Git-listed file; re-exports, namespace/dynamic imports, `.d.ts` imports, types referenced by used exports, and package `exports`/`main`/`bin` count as used.
  - Leaves tests, default exports, tool configs, stories, and Next.js / Expo Router framework routes unjudged; `// unused-export: <reason>` preserves an intentional export, and non-Git trees are skipped.
- Refuse a locale whose keys differ from its catalog's reference locale as `locale-key-parity`, for the catalogs `.passport.json` declares under `rules.i18n` ([README](quality/README.md#locale-keys)).
- Refuse a type declared again under a name a workspace dependency publishes as `shadowed-contract-type` ([README](quality/README.md#copied-contract-types)); keeps one with `// shadowed-contract-type: <reason>`.
- Refuse a second name for one binding in the semantic scanner as `name-alias` ([README](quality/README.md#second-names)).
  - Refuses un-reassigned `const A = B`, `type A = B`, and collision-free local renames on import/export; allows `let`/param/catch copies, external/JSON renames, and explicit structural type annotations.
  - Keeps a second name with `// alias: <reason>` and refuses unused `alias:` comments.
- Judge DevKit's own source with the semantic rules it ships, as the gate stage `quality:scan`.
- Add DevKit previews, so consumers release with a DevKit version before it is published ([dev-delivery.md](../../docs/architecture/dev-delivery.md)).
  - `bun run dev:deliver --consumer <dir> --preview --confirm` commits the working-tree archive into the consumer as `vendor/stitchdevkit/stitchdevkit-preview-<12hex>.tgz` with a `.devkit/devkit-preview.json` receipt.
  - Verifies the preview in `devkit doctor`, `devkit verify`, release checks and `devkit deploy` (receipt, archive SHA-256, lockfile integrity and installed version agree), reports `devkit-preview-active` as a doctor warning, and refuses a broken one with `release-devkit-preview-invalid`.
  - Returns the consumer to npm with `devkit consumer-update . --version <version>`, which retires the receipt and the archive in the same transaction.
- Add `devkit preview` for every other family package, so a consumer releases with an unpublished StitchKit or StitchWire client the same way ([dev-delivery.md](../../docs/architecture/dev-delivery.md)).
  - `devkit preview add <package-dir> --confirm` packs the package tree with its own `prepack` into `vendor/<package>/` and records `.devkit/previews/<package>.json`; `devkit preview retire <name> --version <version> --confirm` pins the published version and removes both.
  - Reports each preview in `devkit doctor` and refuses a release whose preview archive or pin disagrees with its receipt (`release-package-preview-invalid`).
- Add `restarts` and `startedAt` to each role of `devkit dev status` and its `--json` ([dev-stands.md](../../docs/architecture/dev-stands.md)).
  - `restarts` counts the restarts the supervisor made by itself since the role was last started by hand, the same on systemd and launchd; `null` when the supervisor does not say.
  - `startedAt` is when the running process started, ISO-8601; `null` when the role runs no process.
- Add full release capabilities to `defineApp` ([managed-application-runtime.md](../../docs/architecture/managed-application-runtime.md)).
  - Customize root/part/role gates and `gates.graph` (`dir`, `phase`, `dependsOn`, `reads`, `memoryMb`), declare route ids/prefixes, override `readiness`, and forward `content`, `restorePoint`, `preflight`, `install`, `caches`, `migrate.ordering`, and per-role `resourceLimits`.
  - Declare non-process `parts` with independent `check`/`test`/`build` (and optional `dependsOn` / `runs`, refusing idle parts as `app-part-runs-nothing` and dependency cycles).
- Journal every start, stop, restart, remove, park and wake request in `<stateRoot>/apps-control` (`apps-control-record/v1`) across `devkit apps`, `devkit dev`, `devkit process`, `node-dev-stand` and `auto-park` ([dev-stands.md](../../docs/architecture/dev-stands.md#control-journal)).
  - Records `requested` and `finished` (`ok`, `failed`, `refused`, `cancelled`, `unsupported`) with actor and caller metadata, fails closed with `apps-control-audit-unwritable`, streams `app.control` via `node-events-read`, and surfaces `apps.items[].lastControl`.
- Add the typed call `app-control` to the runtime owner, under its own scope `app-control` granted per unit, so a StitchWire service starts, stops, restarts and removes dev stands and quick runs by the same methods as the console ([dev-stands.md](../../docs/architecture/dev-stands.md#node-interfaces)).
  - The journal records the verified `caller` beside the `actor` the call names, and `app.control` events carry it.
  - `createRuntimeOwnerWireClient().controlApps` calls it.
- Add `devkit dev down --persist`, which keeps the roles down after a reboot; `up` starts them at boot again, and `node-snapshot-read` names it per role as `stands.items[].startsAtBoot` ([dev-stands.md](../../docs/architecture/dev-stands.md#control-from-every-surface)).
- Let a managed application part only check: `scripts.build` and `outputs` are optional together, a part without them runs its gates and builds nothing, and the builds that depend on it do not wait for it ([managed-application-runtime.md](../../docs/architecture/managed-application-runtime.md)).
  - `expandApp` is exported from `stitchdevkit/app`, so a project's tests read the expanded release in process.
- Add `runtime.webServerTraversal` (`'runtime-root' | 'state'`) to `defineApp` and managed apps so host-owned web servers cross `<runtimeRoot>` or `<runtimeRoot>/state` via `--x` ACLs across releases and rollbacks (`deployment-readers-missing` if `webServer` is unset).

### Changed

- On larger hosts the whole repository gate now runs the main suite alongside the native, installed and conformance checks. The checks share the admitted worker pool and keep the existing time and coverage limits.
- Upgrade the bundled pins to `stitchkit@0.143.2`, `stitchkit-tui@0.5.17`, `@stitchwire/client@0.36.0`, `ky@2.3.0`, `oxc-parser@0.162.0` and `@modelcontextprotocol/client@2.5.0`; the `stitchkit` floor stays `>=0.142.2 <1`, and the presets are proved on Biome `2.6.11`.
- Let `silent-catch` accept `// tolerates: <reason>` attached to the statement of an empty handler, the marker the strict signals already read.
- Open the applications of the node with `devkit` alone, the same as `devkit apps`: a live view in a terminal, a list elsewhere; flags without a command go to it, and `--help` and `--version` stay `devkit`'s own ([node-update.md](../../docs/architecture/node-update.md)).
- Write `devkit status` to be read: a headline saying what runs here, one aligned field per question in words instead of state names such as `unavailable` and `held`, the command to run under the field it concerns, and times on the machine's clock with how far they are from now.
- Take a managed application's `runtime.policy` field by field: a declaration names what it changes (`policy: { isolation: { relax: [...] } }`) and the rest stays DevKit's default, instead of a declared policy replacing the default whole and the declaration copying six defaults to relax one setting.
- Run the tree checks of `devkit check` (passport, committed release files, product version and release notes, runner packaging, migrations) before the local candidate build, so a missing release note is refused in seconds instead of after the build.
- Start, stop, restart and remove a dev stand from `devkit apps` through `devkit dev` in the stand's root, and a quick run through its lifecycle, instead of calling `systemctl` on their units ([dev-stands.md](../../docs/architecture/dev-stands.md#control-from-every-surface)).
  - The console keeps the stand's dependency order, memory-pause guard and refusals: stopping a role a running dependent needs is refused with `dev-stand-dependency-refused` there as in the terminal.
  - Removing every unit of a stand removes the stand; a stand whose repository is gone can still be removed by its units, and is refused for start, stop and restart (`dev-stand-declaration-missing`).
- Say `remove` instead of `delete` in `devkit apps` (keys `d` and Delete, `CONFIRM REMOVE`).
- Group a project's dev stands as one group in `devkit apps`, so stands the node policy splits for parking no longer show as two applications.
- Enable at boot only the units `devkit dev apply` installs, keeping the enablement of the units already there, so reconciling a stand no longer turns a role kept down back on.
- Count a run as a dev stand's activity only when its working directory is in the stand's tree: a run elsewhere on the node no longer keeps every stand hot, dates its `since` or refuses its park ([dev-stands.md](../../docs/architecture/dev-stands.md#states-and-transitions)).
  - A run whose directory the node cannot read heats no stand and still refuses every park.
- Carry in `node-snapshot-read` what an observer read from `node-dev-stands-read` and `node-stand-pauses-read` ([node-contract.md](../../docs/architecture/node-contract.md)).
  - `stands` names each stand's lifecycle, pin, reclaimable bytes and the node's stand policy.
  - `memory` names the run that holds each pause and lists each run's closed pause (`pauseRuns`).
- Read `releases.publications` of `node-snapshot-read` from the journal `publication-observe` writes, naming `registry`, `packageName`, `version` and `stage` of each publication.
- Print `cache=not-configured (the declaration names no prepareCache)` in the local check line, and say in `devkit check` that the execution capability it prints is this host's and which node the deployment is bound to; an invalid binding is refused there as `devkit deploy` refuses it.
- Stop naming in `domain-empty-default` an empty default its declared type already accepts ([quality-adoption.md](../../docs/architecture/quality-adoption.md)).
  - Accepts `= {}` for all-optional types, `Record`, and indexed accesses; `= []` for array types; test fixtures/factories; and reports unreadable external types as `uncheckedFindings` instead of blocking findings.
- Name the preview form in the refusal of `devkit verify` and `devkit doctor` when `bun.lock` resolves DevKit to an archive no preview receipt names (an `overrides` entry pointing at a packed tree), instead of only the npm version they expected ([dev-delivery.md](../../docs/architecture/dev-delivery.md)).
- Stop naming in `test-weakening-in-diff` a skip that decides at run time (`test.skip(condition, reason)`, `test.skipIf(condition)`) in an added test file; its unconditional `skip`, `only` and `todo` are still named.

### Removed

- Remove the consumer-update bridge to releases before 0.239.0: the controller no longer starts a target that declares no owner protocol, and a consumer must run 0.295.0 or later to be read ([consumer-adoption.md](../../docs/architecture/consumer-adoption.md)).
  - The owner proof is `consumer-update-owner-proof/v2` only; the `v1` and `v1-invocations` forms and their frozen record of releases 0.227.0–0.238.4 are gone.
  - `readsConsumersFrom` of this release is `0.295.0`: a consumer below it is refused with `devkit consumer-update . --version 0.295.0`, the release whose updater still reads it.
- Remove `DesktopDevManagerSchema` and `DesktopDevManager` from `stitchdevkit/release/desktop-dev`, second names for `DesktopDevLaunchdManagerSchema` and `DesktopDevLaunchdManager`.
- Remove the node read `node-publications-read` (`node-publications/v1`), whose registry nothing has written since the owner transaction was retired ([node-control-plane.md](../../docs/architecture/node-control-plane.md)).
  - Every node answered it with an empty list; a caller that asks now gets `unsupported-operation`.
  - A node's publications are read from `releases.publications` of `node-snapshot-read`.
  - A node plane manifest a node of 0.312 wrote still advertises it; it is read with that name passed over, so the node's own status before its update and a peer's snapshot in `devkit apps` stay readable.

### Fixed

- Keep the release intent and attempt already recorded for a publication when another registry retries the same commit. New observer runs can still pick up the latest attempt.
- Use the installed resident socket by default for local node reads on macOS and Linux, including staged nodes. An explicit socket path still takes precedence.
- Follow the account run queue when the node has no explicit profile. Retain short runs across resident reads and ignore filesystem changes from the reader's own locks.
- Refuse console-only remote and overlay requests in a local `apps list` before reading a snapshot. Honor an explicit `apps --node local` even with a saved overlay.
- Normalize generated and bundled SDK files after a fresh build or cache restore so the same files produce the same archive hash across build hosts and umasks.
- Keep target log pages adjacent to their cursors under byte limits, including tail reads. Preserve whole UTF-8 characters when truncating a single oversized entry.
- Count creation of the gate state directory in workspace preparation time.
- Refuse to overwrite a managed LaunchAgent whose bundle association and launcher disagree during `dev apply` and `process run`. A coherent legacy job can still migrate.
- Fix removing a dev stand leaving its declaration in `dev-stands.json`, which `devkit apps` then showed as `missing` roles ([dev-stands.md](../../docs/architecture/dev-stands.md#removal)).
  - `devkit dev remove` and `remove` in `devkit apps` withdraw the stand once none of its units remain, archiving the previous file under `<stateRoot>/node-policy-history/`.
  - A declared role whose unit is already gone is removed instead of refused with `owned unit file not found`.
- Fix `stands` of `node-snapshot-read` naming `/` as every role's `projectRoot`: it names the root the stand is declared in, with the repository, working directory and active time of its unit, and a stand the declaration does not name makes the section unavailable with the reason.
- Read a role whose unit systemd no longer has as one without a working directory, so `node-snapshot-read` and `readNodeApps` keep answering after a stand is removed while still declared, instead of refusing the whole `apps` section as `operation-failed`.
- Launch macOS `devkit process` and `devkit dev` jobs through signed StitchDevKit with its own bundle association. A signed application's main executable can run as its own job ([quick run](../../docs/architecture/quick-run.md)).
  - Migrate earlier direct jobs on `process run`, `start`, `restart` or `dev up`. Refuse a bundle association that does not match the program and preserve the original command, environment and logs.
- Inspect processes during a dead run's scratch cleanup only while its directory still exists. Do not warn about a missing directory when an unrelated short-lived process hides its descriptors.
- Pin every copy of a previewed package to its archive. `devkit preview add` sets `overrides.<name>` in each install root that resolves the package, including dependencies of the SDK ([dev delivery](../../docs/architecture/dev-delivery.md)).
  - `devkit doctor` identifies any lockfile copy outside the archive. A pre-existing override is preserved and its conflict reported. Retiring a preview removes the overrides it created.
- Accept a verified package preview in `devkit doctor` and consumer updates. `--align` keeps the preview pin. Any other override of that package still fails with `devkit-sdk-dependency-override`.
- Make the `devkit release` commands `check`, `gate` and `deploy` wait for the node's run place. Restore the command prefix when starting the admitted runner.
- Stop refusing `z.cuid()` as legacy Zod and stop sending `z.string().cuid()` to `z.cuid2()`: `z.cuid()` is current Zod 4 API, the method form now moves to `z.cuid()`, and a CUID v1 id (a Prisma `@default(cuid())`) keeps validating as one.
- Keep a dev stand's `since` while a node run holds it hot: it is the run's admission (`activity.activeRunsSince`, new in the snapshot) or an earlier source change, not the moment of the read, so two reads during one run answer the same time.
- Show the required `file:` pin and `bun run dev:deliver --consumer <dir> --preview --confirm` when a package override or npm version disagrees with `.devkit/devkit-preview.json`.
- Name why `devkit doctor` answers `stale`: a non-blocking `dependency-state` warning gives the stale dependency and the inspection's reason (such as `gate reuse blocked: gate-impacting source changed`), so the headline no longer stands alone above passed checks.
- Fix `devkit deploy` of a project declared with `defineApp` in `devkit.config.ts` stopping on the node with `the release declaration exports none of managedApplicationRelease, staticSiteRelease and releaseDeployConfig` after the local half had passed.
  - Expands the short declaration inside `runReleaseProjectCommand` for the command's `-e` (or `bind <environment>`) environment, so the runner generated for the node releases it exactly as `devkit release` does on the operator's checkout.
  - Carries what that expansion reads of the repository (package manifests, workspace globs, `.passport.json`, shipping paths) inside the generated runner, because the node holds the runner and not the repository; the release, its journal record (`observation-operator-record`) and every other node command no longer stop with `app-package-missing: package.json is not readable`, and a read the runner did not record is refused as `app-tree-unrecorded`.
- Fix the first systemd release of a PM2 application that serves a Wire service failing at `activate` with `wire-service-binding-changed: <service> belongs to a different generation` ([release-engine.md](../../docs/architecture/release-engine.md)).
  - The handoff takes back the service the PM2 release published on its release socket under the deployment's `runtime/wire`, so the unit publishes it on its own socket.
- Fix a systemd release refused at activation, and its automatic rollback refused, with `Process executable is outside its binding` when its declared interpreter is a link to the installed runtime (`/root/.bun/bin/bun` pointing into `/usr/local/lib/bun`).
  - The kernel's executable is compared with the interpreter both as declared and through its links.
- Fix a release refused at verify, and its automatic rollback refused, when the program writes its title over its arguments (`next start` under node reads `next-server (v16.5.1)` in `/proc/<pid>/cmdline`).
  - The arguments are read from the installed unit's `ExecStart` while the kernel's executable is the declared interpreter.
- Fix `ExecStart` arguments containing `$` reaching the unit unescaped, so systemd substituted an argument `$NAME`, or `${NAME}` anywhere in one, from the environment instead of passing it literally.
- Fix `devkit quality check` passing a changelog whose release notes lack the summary paragraph its release unit requires, which `devkit deploy` then refused with `release-content-summary-missing` ([product-release.md](../../docs/architecture/product-release.md)).
  - The `changelog` step reads the unit's `summaryPolicy` from the project's declaration and reports the deploy's refusal at the line of its section.
- Fix every refusal of a failed `devkit deploy` ending in `Next: devkit deploy --help`: the refusal's own code chooses the next command, so a refusal about the release notes names `devkit check` and a component selection refusal its own command.
- Fix `release-content-notes-not-declared` and `product-notes-must-describe-the-release` naming only their code; they name the unit, the version and the section the release reads.
- Fix `devkit rollback` to a release whose runner an older DevKit built failing with `rollback-failed: The retained runner exited 1 before recording an attempt`, because that runner could not read the records a later DevKit left on the node ([release-engine.md](../../docs/architecture/release-engine.md)).
  - The runner this invocation builds with the node's current DevKit leads the rollback, remote and `--local`; the target's retained runner is not started.
  - The public probes run once, in the verification under the operator's attempt, not first in the activation.
- Fix a release switching to a unit that cannot enter a node directory it declared, which then failed its startup after the switch ([managed-application-runtime.md](../../docs/architecture/managed-application-runtime.md)).
  - Release admission compares the unit's account with the directory's owner, group and mode and refuses with `node-directory-unreachable` before it changes anything.
  - A root unit passes any mode only when its isolation relaxes `capabilities`; under the default sandbox a directory another account keeps at `700` is closed to it.
  - `devkit check` asks the bound node the same question through `apps deployment-directories` and refuses in the same words before the tag; what it cannot read it says it did not check.
- Fix the output of `devkit deploy` run from another machine omitting the lines the engine printed on the node, such as `⚠ supervisor handoff: stopped web in PM2 before systemd starts this release` and `↺ supervisor handoff: started web again in PM2`.
  - The node hands each such line to the operator as an `engine.said` event of `release-progress/v1` ([release-observation.md](../../docs/architecture/release-observation.md)), and the terminal prints it under its stage.
- Fix a refused first systemd release leaving the application without processes: the handoff now stops the PM2 predecessor (`pm2 stop`) and removes it only after the target started; when the target does not start, it starts the predecessor again and publishes its Wire services again, and says so.
- Fix `devkit deploy` refusing with `component-selection-refused: serving-binding-missing` when a declared process is not run by the serving release, such as a PM2 process renamed by its move to a systemd service or a newly added role.
  - Measures such a component from every input it tracks at the target and publishes it, instead of requiring a manual `--force-full`.
- Fix `Next:` of a `component-selection-refused` refusal pointing at `devkit deploy --help`; each refusal reason now names the command that resolves it.
- Fix the generated release runner ending a refusal as an uncaught error, which printed the minified line of the bundle and its stack before the reason; it writes `error:` with `Next:` and exits 1, and a defect keeps its stack.
  - Bounds each line and the whole of a node child's error output quoted in a refusal (journal record, verification, transition delivery, garbage collection, node questions).
- Fix `devkit deploy` of a project built in the stable build workspace stopping at its build with `wire-service-descriptor-refused: … managed file has multiple links`.
  - Moves the built outputs into `releases/<sha>` instead of hard-linking them, so every file the node reads as a managed file belongs to the release alone.
- Fix `devkit doctor` and `devkit verify` refusing with `devkit-sdk-shadow-provider-or-stale-resolution` in a workspace that holds a package DevKit depends on at the same version.
  - Reads the package through its exports, as every importer does, instead of from inside it, where its own `tsconfig.json` paths pointed a public subpath at its sources.
- Fix `CompatibleNodeMemoryPauseSnapshotSchema` refusing every answer of `node-stand-pauses-read --json` that had a history (`history.0.stands.0 Invalid input: expected string, received object`); the command and the reader take the record from one declaration.
- Fix `node-events-read` never carrying `run.queued`, `run.started`, `run.finished`, `memory.paused` or a publication on a node whose resident service names no profile; the run and pause sources read the default profile, and every publication transition is an event in `releases`.
- Fix the desktop dev Vite supervisor exiting with code 1, and taking the whole dev stand down with it, when `ps` did not answer within five seconds on a loaded machine.
  - Reads a CPU share it cannot measure as unknown, and retries any other failed step of the watch after a wait that doubles up to `maxFailureBackoffMs`, logging the 1st, 2nd, 4th… failure in a row and recording `DEV_VITE_WATCH_STEP_FAILED`.
  - Signals the Vite pid directly when its process tree cannot be read during a stop.
- Fix `devkit release gate` (and `devkit verify --gate`) failing on a fresh checkout with `Cannot find module '.prisma/client/default'` while the same commit released green on the node ([release-adoption.md](../../docs/architecture/release-adoption.md)).
  - Runs the declared `commands.generate` in the checkout before the gates, as the node does after its install, and refuses a generation that changes a tracked file with `gate-generation-changed-tracked`.
- Fix the desktop dev bundle runner ending with code 143 and leaving the app it started running when `SIGTERM` arrived just after the app was up.
  - Installs its shutdown listeners before it starts the parent-exit watcher, so a signal is always handled through the stop gate.
  - Adds `processTableTimeoutMs`, `failureBackoffMs` and `maxFailureBackoffMs` to `ViteWatchLimits`, each defaulting to `VITE_WATCH_LIMITS`.
- Fix `followNodeEvents` over the local node socket answering `transport-error timeout` on every quiet page when `waitMs` exceeded two seconds; the read now waits `waitMs` beyond its own bound.
- Fix `bun run dev:deliver --preview` with several consumers leaving the first ones delivered when a later one is refused; every consumer is judged before the first is written.
- Fix a run in a public checkout without its own `.passport.json`, or in a local clone of one, entering the node's run line with no project.
  - Takes the project from the private checkout beside it that declares the repository as its `source.repositoryId`, and a clone whose `origin` is a local path from the checkout it was cloned from; two conflicting claims or a clone of a clone name none.
- Fix `devkit verify --gate` ending a red step of the consumer's gate as an uncaught error that printed the source lines of the bundle and its stack under the step's output; it writes `error: Consumer check failed: …` with `Next:` and exits 1, and a defect of the verifier keeps its stack.
- Fix `stitchdevkit-apps-update.service` ending `failed` on every tick of a node whose update is held or already running, and skipping its stand sweep and abandoned-run reconciliation then; `SuccessExitStatus` names the held and busy exit codes.
- Fix stage log redaction replacing systemd unit names with `[redacted]` from non-secret `.env` values; `releaseRedactionValues` now redacts only secrets, credentials and URL passwords.
- Fix `darwinProgramNativePackaging` refusing Linux-only targets (`linux-x64`) with `NATIVE_ASSET_MISSING` when Darwin `.node` addons are absent, while keeping Darwin fail-closed and warning in `devkit preview add` on incomplete `native-assets.json`.
- Fix first deploys over legacy layouts and missing systemd accounts: admission verifies every unit's `User=`/`Group=` before `prepare`/`migrate`, legacy `current` links fail with `legacy-current-release-link`, `first-host` flags legacy `releases/*`, and empty `repo.git` gets a full bundle.
- Fix automatic rollback failing with `Revision-bound systemd unit is missing` after a failed `verify` on a first `pm2 -> systemd` release: defers `pm2 delete`/`save` until `verify` passes, restores PM2/Wire/routes on failure, and refuses retained PM2 manifests without handoff.
- Fix `devkit apps` and `readNodeApps` flagging monorepo systemd roles with relative `boot.cwd` as `process-binding-drift`; `systemdOperatorRow` now checks `WorkingDirectory` against `path.resolve(releaseRoot, boot.cwd ?? '.')` confined to `releaseRoot`.

## 0.312.0 — 2026-12-11

Adds native macOS launchd supervision for quick-run and DEV stands, multi-node apps TUI with release analytics, dev-sdk primitives and upgrade fixes.

### Added

- Add native macOS `launchd` supervision and observation for `devkit process`, `devkit dev` and `devkit apps` ([quick-run.md](../../docs/architecture/quick-run.md), [dev-stands.md](../../docs/architecture/dev-stands.md)).
  - Manages rootless `0o600` LaunchAgent plists under `~/Library/LaunchAgents/` (`gui/<uid>` with `user/<uid>` fallback), XML-safe Base64 ownership markers, reverse dependency stop waves, `lsof` listening-port scans, `ps`-based process telemetry, `~/.cargo/bin` in the default macOS `PATH` when present, and `node-snapshot/v1` / `host-apps-snapshot/v3` discovery.
  - Handles macOS transitional `launchd` startup states (`xpcproxy`, `spawn scheduled`, `spawning`) and `runs`-tracked post-`bootstrap`/`kickstart -k` settlement across `devkit dev up`/`restart` and `devkit process run`/`restart` while failing fast on real crashes.
- Add multi-node switching, configurable overlay mode, live domains and release analytics to the `devkit apps` TUI ([CONSUMER_BREAKING_CHANGES.md](./CONSUMER_BREAKING_CHANGES.md)).
  - Adds peer discovery from deployment bindings via `targetSsh`, single-node switching (`n`/`N`), persisted overlay defaults (`m`/`d` → `~/.config/stitchdevkit/apps-console.json`), nginx and route `Domains`, last release transitions (`prev → curr`), and the `2 Releases` tab (`R`, `g`, `[`/`]`) with duration sparklines, `last 5 vs prior 5` trends and stage breakdown bars.
  - Hides completed `oneshot` jobs by default (`o` toggle), clears `failed` units on `s` stop via `reset-failed`, surfaces group incidents, moves Inspector toggle to `i`, and adds confirmed ownership-verified deletion (`d`/`Delete`) for local DEV stands and `quick-run` units.
- Add the reusable `stitchdevkit/dev-sdk` subpath and universal local dev-SDK release guard ([CONSUMER_BREAKING_CHANGES.md](./CONSUMER_BREAKING_CHANGES.md), [dev-delivery.md](../../docs/architecture/dev-delivery.md)).
  - Exports content-addressed private `~/.cache/<product>/dev-sdk/` store, manifest, rotation, status, clear and atomic reversible consumer `use`/`restore` primitives (`publishDevSdk`, `inspectDevSdkStatus`, `clearDevSdk`, `useDevSdkInConsumer`, `restoreDevSdkInConsumer`).
  - Broadens `assertNoConsumerDevDeliveryForRelease` across root, workspace and `overrides` manifest sections to refuse absolute `file:` paths, `file:~/`, `dev-sdk/` paths, `-dev.s<12hex>.tgz` tarballs and `.devkit/dev-sdk-restore-*.json` backups while keeping relative vendored release archives and non-release verification allowed.
- Export `readDeploymentBinding`, `DeploymentBindingSchema`, `ReleaseNodeBindingRefusal` and `sshRetiredHandoffTarget` from `stitchdevkit/release` and resolve bound deployment targets automatically inside `executeReleaseGates`.
- Add the typed `stitchdevkit/node` SDK facade and extend `devkit apps logs`, `devkit dev logs` and `node-target-log-read` for `dev-stand` and `quick-run` targets ([CONSUMER_BREAKING_CHANGES.md](./CONSUMER_BREAKING_CHANGES.md), [README.md](./release/README.md)).
  - Exports `readNodeApps`, `readNodeTargetLogs`, `readLocalNodeApps` and `readLocalTargetLogs` on `stitchdevkit/node` (plus zero-StitchKit `readNodeAppsFromClient` / `readNodeTargetLogsFromClient` on `stitchdevkit/release/read-only`) over Linux Unix sockets, macOS `launchd` and StitchWire with explicit typed failure statuses and zero CLI/`systemctl`/`journalctl`/`ssh` spawning.
  - Resolves `dev-stand` and `quick-run` selectors (full 4-part selector, `alias/process`, unique alias and unit) across `devkit apps logs` and `node-target-log-read` on Linux and macOS, adding `--since <iso|duration>`, literal `--match <text>`, `-n` alias and syslog-header-free structured `entries` (`ts`, `line`, `unit`, `target`) without syslog prefixes.
- Add `--stop-timeout-ms` (`1000..600000`, default `15000`) to `devkit process run` and propagate graceful drain budgets through macOS `launchd` stop and restart helpers ([quick-run.md](../../docs/architecture/quick-run.md)).
  - Writes `ExitTimeOut` (`ceil(ms/1000)`) on macOS `launchd` and `TimeoutStopSec=<ms>ms` on Linux `systemd`, displays `stop=<ms>ms` / `stopTimeoutMs` in `devkit process status`, preserves it in `devkit process export`, and scales `waitUntilLaunchdReleased`, `stopLaunchdAgent` and `createLaunchdManagerDriver` wait budgets past 5 s so process-group drains complete cleanly.

### Changed

- Raise the minimum bundled `stitchkit` floor (`RELEASE_STITCHKIT_RANGE`) from `>=0.140.0 <1` to `>=0.142.2 <1` and upgrade the bundled pin to `stitchkit@0.142.2` ([CONSUMER_BREAKING_CHANGES.md](./CONSUMER_BREAKING_CHANGES.md), [release-suite.md](../../docs/architecture/release-suite.md)).
  - Delegates macOS `launchd` plist rendering (`exitTimeoutSec`, `startInterval`, `startCalendarInterval`), full `launchctl print` inspection (`parseLaunchctlPrint`), transitional startup state classification (`isLaunchdStartingState`), and `system`/`gui`/`user` domain resolution (`resolveLaunchdDomain`) to `stitchkit/service-host`, removing duplicate local parsers and XML splicing.

### Fixed

- Fix `0.309.x` to `0.312.0` host upgrades on Linux and macOS.
  - Migrates legacy `apps-profile.json` fields, prunes legacy `kind: "pm2"` entries from `catalog.json`, quarantines completed legacy PM2 operations, tolerates retained `0.309.x` release manifests in `wakeup` and `node-read-service`, and keeps `apps-install` JSON stdout clean.
- Fix Ubuntu 22.04 (`systemd 249`) observation and journal cursor capture by replacing unsupported `systemctl show --timestamp=unix` flags with UTC timestamp parsing and bootstrapping empty journal namespaces when `journalctl` exits `1` with `No journal files were found.`.
- Fix `devkit consumer-update` on workspace-relative vendored tarballs (`ENOENT`), install nested boundaries deepest-first while preserving `package.json` formatting, and restore `--install` CLI wiring.
- Fix `--node-target-root` propagation through `devkit release run` and node-half inspection/recovery commands (`assertBoundToThisNode`, `gc`, rollback, verification and operator commands).
- Fix `devkit doctor` gate/static-site hints and migration templates, and add Darwin/cross-platform shard memory sampling without Linux `/proc`.
- Fix DEV stand policy ceiling (`startTimeoutMs`/`stopTimeoutMs` up to `600_000` ms plus `TimeoutStopSec=` inheritance when `roles` is omitted), conditional `~/.cargo/bin` inclusion in macOS LaunchAgent `PATH`, and `devkit.dev.ts` loading in filtered monorepos without root `node_modules/stitchdevkit`.
- Isolate Linux StitchWire owner sockets inside `0700 root:root` `/run/stitchdevkit/wire/` and preserve `WireServiceError` diagnostics in `stitchdevkit/node`.
  - Moves `node-observation.sock`, `runtime-owner.sock` and `consumer-update-authority.sock` away from the `0750 root:stitchdevkit-read` local read socket directory, and maps `WireServiceError` (`code`, `refusal`, `delivery`) in `read-only-client` and `stitchdevkit/node` without hiding policy refusals as generic delivery failures.
- Fix `cursor` + `since` pagination across Linux `journalctl` and macOS `launchd` log readers without passing mutually exclusive `--cursor=` / `--after-cursor` and `--since=` flags to `journalctl`.
  - Applies `since` as a post-filter over anchored cursors while preserving anchor checks and clean window-boundary termination, and adds matching `older` / `newer` offset pagination in the file-backed LaunchAgent log reader.

## 0.311.0 — 2026-12-10

Adds declaration defaults, passport domain and port helpers, expanded short app declarations, probe headers and consumer dogfooding fixes.

### Added

- Add `.passport.json` placement helpers and declaration types to `stitchdevkit/release`.
  - Exports `passportSiteDomains`, `requirePassportSiteDomain`, `requirePassportSitePort`, `loopbackProxyHeaders`, `DeclaredPlacement`, `PassportSiteSource` and `DeclaredProductionRuntimeTarget`.
  - Accepts both directory paths and statically imported `.passport.json` objects so standalone bundled release runners resolve sites without reading the remote working tree, excluding `www.<apex>` redirect aliases by default when the apex is placed on the same `(environment, target)`.
- Expand short `defineApp` declarations and `devStandFromApp` for custom ports, external TLS and single-role bots ([managed-deployment.md](../../docs/architecture/managed-deployment.md), [dev-stands.md](../../docs/architecture/dev-stands.md)).
  - Adds `portEnvironmentName` and `tls` on `bunApi`/`nextApp`, per-role `unit`, `env`, `exclusiveResource`, `health.timeoutMs` and `dev.port`, top-level `sshAgent`, `shutdown`, `releaseTransition`, `processActivation`, `stateExporter`, `resourceLimits`, `generate`, `telegramBot.readiness` and `gates.perRole`, preserves single-role identity (`roles: { [app.id]: ... }`), and resolves fixed DEV ports and custom port variables in `devStandFromApp`.
- Add validated HTTP `headers` support (`HttpProbeHeadersSchema`) across boot probes, systemd managed units, `bunApiRole`/`nextAppRole`, `defineApp` and `devkit dev` readiness probes.
- Add epoch probe context helpers and consumer working-tree dogfooding support ([dev-delivery.md](../../docs/architecture/dev-delivery.md)).
  - Exports `readEpochProbeContext` and `EPOCH_*_ENV` constants on `stitchdevkit/release/epochs`, exports `RepositoryProductReleaseDeclarationSchema` from `stitchdevkit/release`, and enables fail-closed consumer working-tree dogfooding for `devkit doctor`, `devkit verify` and `devkit consumer-update --check`.

### Changed

- Default systemd `group` to `user` and declaration `operator.app` to `project.id` while keeping sealed runtime manifests strict.
  - Applies `group ?? user` across `SystemdManagedBootBindingSchema`, `ManagedApplicationReleaseDeclarationSchema` and `SystemdScheduleBindingSchema`, and materializes `operator.app ?? project.id` in `ReleaseProjectSchema`, `RepositoryReleaseProjectSchema` and `createProductionRuntimeManifest`.
- Harden consumer working-tree `dev:deliver` and `dev:restore` workflows ([dev-delivery.md](../../docs/architecture/dev-delivery.md)).
  - Hides temporary `.devkit/dev-*` artifacts via a reversible fenced block in `.git/info/exclude`, installs nested standalone boundaries deepest-first before the consumer root, refuses delivering into an already-managed nested consumer, and preserves live `package.json` edits on `dev:restore`.
- Allow `devkit release gate` and `devkit release <subcmd> --help` to run offline without host bindings, allow `devkit epoch due`/`init` without SSH probes, and exclude `www.<apex>` redirect aliases from `defineApp` HTTP availability targets.
- Speed up file hashing, journal tail cursors, traffic-switch handovers and library package preparation.
  - Uses `Bun.CryptoHasher` under Bun (with `node:crypto` fallback) in `fileSha256` and runtime store hashing, avoids a redundant second `journalctl` call on single-line tail reads without a cursor, reuses the self-checked staged binary on the first traffic-switch handover attempt, and batches library import scans and helper builds.

### Fixed

- Fix `runGc` ignoring `--node-profile-file` and `--node-state-root`, fix compiler-place profile cache misses across ephemeral snapshot directories via `DEVKIT_COMPILER_PROFILE_CWD` and `DEVKIT_COMPILER_PLACE_CACHE_DIR`, and cancel HTTP probe response bodies in DEV stand readiness checks.
- Fix host `devkit update` cross-schema self-verification and `PATH` shadowing by delegating post-install verification to the updated binary outside `node_modules/.bin`.
- Fix compiled multicall CLI `argv[0]` delegation (`doctor`, `quality`, `verify`, `consumer-update --check`), `devkit deps` usage hints and error formatting without classifying own errors by message text ([devkit-cli.md](../../docs/architecture/devkit-cli.md)).
- Fix `devkit doctor` edge cases across monorepos and library repositories ([consumer-adoption.md](../../docs/architecture/consumer-adoption.md), [release-explain-and-migrations.md](../../docs/architecture/release-explain-and-migrations.md)).
  - Skips `.release-artifacts` and catches `BoundedFileReadError` in PM2 migration scans, ignores nested templates when a library repository is not released by the DevKit engine, skips `stitchdevkit/release/library` declarations in app-migration hints, quotes non-identifier role keys in generated snippets, and updates doctor command wording to `devkit verify`/`devkit quality check`.
- Fix monorepo imports, passport defaults, shipping paths and DEV stand observation edge cases.
  - Fixes monorepo self-imports in `application-imports`, aligns `layout.documentationRoots` defaults, includes custom `migrate.schema` paths in `databaseInputs`, widens `getReleaseProcessBindingEnvironment` to `RepositoryReleaseProject` with `boot.wireServices`, filters deleted paths from `deriveShippingPaths`, prevents single-package `devkit dev` recursion, and preserves `Type=oneshot` DEV job units in `apps list`.

## 0.310.0 — 2026-12-09

Consolidates DevKit into one systemd-first runner and CLI, removes PM2, adds short app declarations, built-in traffic switching and the node contract.

### ⚠️ Breaking changes

**Who must act:** Every consumer project and CI workflow invoking legacy `devkit-*` binaries or PM2 supervisors, Linux hosts with PM2 fields in `/etc/stitchdevkit/*.json`, consumers of `defineManagedApplicationRelease` and `defineReleaseDeployConfig`, repositories with `devkit.dev.ts`, callers of `createSystemdSupervisor({ targetBindingHandoff })`, consumers of Prisma migration safety and `httpAvailabilityMeasurement`, and strict parsers of `host-apps-doctor/v1`, `release-explain/v1`, `DefaultGate`, `consumer-update-run/v1` or resident read refusals.

- Consolidate all 12 legacy `devkit-*` package binaries into the single `devkit` binary (`devkit <subcommand>`) ([CONSUMER_BREAKING_CHANGES.md](./CONSUMER_BREAKING_CHANGES.md), [devkit-cli.md](../../docs/architecture/devkit-cli.md)).
  - Removes `devkit-doctor`, `devkit-verify`, `devkit-quality`, `devkit-update`, `devkit-vendored`, `devkit-run`, `devkit-apps-install`, `devkit-release`, `devkit-artifact-gate`, `devkit-land`, `devkit-deps` and `devkit-dev` from `package.json` `bin`.
  - Updates default gate commands, consumer layout checks, doctor diagnostics and release templates to invoke `devkit <subcommand>`, and removes `devkit` from `shadowed-node-commands` in `devkit doctor`.
- Remove PM2 supervision, adapters, host-apps observation, desktop-dev PM2 manager and `pm2`/`pidfile` dev-stand roles completely ([CONSUMER_BREAKING_CHANGES.md](./CONSUMER_BREAKING_CHANGES.md), [systemd-migration.md](../../docs/architecture/systemd-migration.md)).
  - Removes `createPm2Supervisor`, `createPm2RuntimeAdapter`, `pm2CliEnvironment`, `createPm2TargetBindingHandoff`, `capturePm2PredecessorReplacement`, `stitchdevkit/release/pm2-predecessor-maintenance`, `runtime.mode`, `stopExitPolicy`, `predecessorStopPolicyAdoptions`, `adoptedRuntimeStatePaths` and `--predecessor-replacements-file`.
  - Removes PM2 fields from `/etc/stitchdevkit/apps-profile.json`, `/etc/stitchdevkit/release-memory.json` (`pausePm2`/`keepPm2`) and `/etc/stitchdevkit/dev-stands.json` (`kind: "pm2"` / `kind: "pidfile"`); `dev-stands.json` omitting `roles` derives them from `devkit dev` systemd units.
  - Refuses rollback into a retained pre-systemd release manifest carrying `kind: "pm2"` with `runtime-target-kind-unsupported` before stopping the live service.
- Move host-owned facts (`runtimeRoot`, `serviceUser`, `ports`, `domain`, `deploymentReaders`) out of release declarations and remove `ReleaseDeployProfileSchema` ([CONSUMER_BREAKING_CHANGES.md](./CONSUMER_BREAKING_CHANGES.md), [managed-deployment.md](../../docs/architecture/managed-deployment.md)).
  - Declarations naming host facts fail closed with `node-fact-in-declaration`; ports are issued or adopted by the node (`role-port-issued-by-node`), web server accounts live once in `node-profile.json` (`webServer.user`), and environment selection uses `devkit.config.ts` with `-e <env>` instead of `--profile`/`--env`.
  - Refuses adopting a port already held by another variable of the same deployment (`deployment-port-adoption-refused` / `variable-conflict`) during both `plan` and `apply`.
- Wire the node's traffic switch automatically in `createSystemdSupervisor` and report `interruptionMs: null` on handoffs ([CONSUMER_BREAKING_CHANGES.md](./CONSUMER_BREAKING_CHANGES.md), [traffic-switch.md](../../docs/architecture/traffic-switch.md)).
  - Removes `createSwitchTargetBindingHandoff`, `SwitchTargetBindingHandoff` and `SystemdTargetBindingHandoff` from `stitchdevkit/release/adapters` and removes `targetBindingHandoff` from `createSystemdSupervisor`.
  - `executeTargetBindingHandoff` returns `processActivation.interruptionMs: null` instead of a hardcoded `0`; read measured HTTP continuity from `serviceAvailability` (`availabilityMeasurement`).
- Enforce default systemd service confinement, path visibility and scheduled-role socket grants ([CONSUMER_BREAKING_CHANGES.md](./CONSUMER_BREAKING_CHANGES.md), [systemd-migration.md](../../docs/architecture/systemd-migration.md)).
  - Revision-bound role and scheduled units run under the full default sandbox (`ProtectHome=read-only`, `PrivateDevices`, kernel/clock/namespace/syscall/capability/proc confinement); roles requiring looser boundaries declare `policy.isolation.relax`.
  - Host unit writers refuse unit paths under `/tmp` or `/var/tmp` hidden by `PrivateTmp=true` with `unit-path-hidden-by-isolation`.
  - Scheduled roles resolve `runtime.nodeSockets` against node grants identically to continuous roles (`node-socket-capability-unavailable`).
- Run application gates again in per-role managed releases, enforce per-role build script ownership and refuse unreachable or duplicate gates ([CONSUMER_BREAKING_CHANGES.md](./CONSUMER_BREAKING_CHANGES.md), [managed-application-runtime.md](../../docs/architecture/managed-application-runtime.md)).
  - `<appId>-check`, `<appId>-test` and `<appId>-lifecycle` run once in every non-`no-op` release plan; role gates matching the application's script in the application package merge under the application gate id.
  - Per-role declarations reject an unused `application.scripts.build` when every role declares its own `scripts.build`, and reject omitting it when any role lacks one; `ManagedApplicationRuntimeDeclarationSchema` makes `scripts.build` optional.
  - `defineReleaseDeployConfig` refuses unreachable gates/builds and duplicate gate commands; `defineManagedApplicationRelease` refuses probes targeting unknown processes.
- Import DEV stand declarations from `stitchdevkit/release/dev-stand` and require a `bun` executable in `--bun-path` ([CONSUMER_BREAKING_CHANGES.md](./CONSUMER_BREAKING_CHANGES.md), [dev-stands.md](../../docs/architecture/dev-stands.md)).
  - Removes `defineDevStand` and its companion helpers/schemas from the `stitchdevkit/release` root export.
  - `devkit dev` refuses any `--bun-path` or host `bunPath` not naming `bun` with `dev-stand-executable-unsafe`, and restarts rewritten units automatically during `devkit dev up`.
- Require maintenance verdicts for more Prisma migration statements, count every availability attempt and tighten validation contracts ([CONSUMER_BREAKING_CHANGES.md](./CONSUMER_BREAKING_CHANGES.md), [migration-safety.md](../../docs/architecture/migration-safety.md), [availability-and-switching-policy.md](../../docs/architecture/availability-and-switching-policy.md)).
  - Recognises Prisma 7 multi-clause `ALTER TABLE`, `SET DATA TYPE`, `SET NOT NULL`, `RENAME COLUMN`, `RENAME TO`, `ADD COLUMN … NOT NULL` without `DEFAULT`/identity/`SERIAL`, `DROP [MATERIALIZED] VIEW` and `ALTER TYPE … RENAME`.
  - `httpAvailabilityMeasurement` and `sampleHttpTargets` sample over kept-alive `node:http` connections (reporting `ECONNRESET` instead of silently resending) and remove the `request` option in favour of per-target `headers`.
  - Refuses HTTPS probe CA files holding no `-----BEGIN CERTIFICATE-----` and backlog task files without a date (`task-name-undated`).
- Update strict JSON consumers for new required fields and structured refusal codes ([CONSUMER_BREAKING_CHANGES.md](./CONSUMER_BREAKING_CHANGES.md), [node-contract.md](../../docs/architecture/node-contract.md), [release-explain-and-migrations.md](../../docs/architecture/release-explain-and-migrations.md)).
  - `host-apps-doctor/v1` adds required `unitIsolation` and `nodeRuntimes`; `DefaultGate` adds `unreadable-passport`; memory pause wait reports `stand-state-unreadable`; resident read socket returns `reason: 'unsupported-operation'` for unknown operations; `devkit explain --json` emits `release-explain/v1`; `ConsumerUpdateResultSchema` adds `appliedMigrations`.

### Added

#### Unified CLI and short app declarations
- Add the `stitchdevkit/app` subpath for single-file production and DEV stand declarations ([managed-deployment.md](../../docs/architecture/managed-deployment.md), [dev-stands.md](../../docs/architecture/dev-stands.md)).
  - Exports `defineApp`, `bunApi`, `nextApp`, `bunWorker`, `telegramBot` and `prisma` for root `devkit.config.ts` with transitive `workspace:*` discovery, automatic `productRelease`, `.passport.json` routes, `devkit dev` integration and `-e <env>` selection.
- Add unified `devkit` CLI subcommands, structured hints and published JSON schemas ([devkit-cli.md](../../docs/architecture/devkit-cli.md)).
  - Adds `devkit releases`, argumentless `devkit rollback`, zero-echo `devkit env <list|set|unset|diff>` (atomic `0600` writes and key-only node diffs), single-command `devkit setup`, `Next:` error hints, bounded secret-redacted failed-role log tails, automatic agent/non-TTY detection and `stitchdevkit/cli`.
- Add the declaration-free systemd process launcher (`devkit process` and `devkit dev run`) with `list`, `status`, `logs`, `restart`, `stop`, `delete`, `export` to `devkit.dev.ts` and automatic `HostAppsSnapshot` visibility ([quick-run.md](../../docs/architecture/quick-run.md)).
- Add read-only pre-release process launch comparison (`devkit release launch-diff [--json] [--local] [--legacy-dump <file>] [-e <env>]`) with distinct exit codes (`0` unchanged, `2` changed, `3` unknown) and zero reads of `EnvironmentFile` secrets ([launch-diff.md](../../docs/architecture/launch-diff.md)).
- Add the `stitchdevkit/release/dev-stand` subpath, conditional `dependsOn` (`started`, `healthy`, `completed-successfully`), one-shot `job` roles and `devkit dev ready`, `ports` and `graph` commands ([dev-stands.md](../../docs/architecture/dev-stands.md)).

#### Runtime, traffic switching and node observation
- Add `singleInstance` traffic-switch pause support for single-instance roles ([traffic-switch.md](../../docs/architecture/traffic-switch.md)).
  - Declares `singleInstance: true | { maxPauseMs?: number }` to hold incoming requests under a bounded `devkit-switch` pause while restarting in place, with `trafficSwitching.roles` in `explain` and pre-restart ceiling validation (`traffic-switch-pause-exceeds-ceiling`).
- Add the node Bun runtime store (`<nodeStateRoot>/runtimes/bun-<version>-<sha12>/bun`) with SHA-256 generation pinning (`boot.launcherSha256`), fail-closed verification, node-wide GC and `apps doctor` `nodeRuntimes` reporting ([systemd-migration.md](../../docs/architecture/systemd-migration.md)).
- Add the unified typed node observation contract (`node-snapshot/v1`, `node-event-page/v1`, `node-target-log-page/v1`) ([node-contract.md](../../docs/architecture/node-contract.md)).
  - Built from dual-projection schemas with 13 frozen reader JSON Schemas under `contracts/node/`, 10 fault-isolated snapshot sections, `ne1_`/`tl1_` stateless cursors, `stitchdevkit-read` non-root socket group (`0660`), `SO_PEERCRED` `callerUid` audit, and exports on `stitchdevkit/release/read-only` and browser-safe `stitchdevkit/release/contracts`.
- Add `release-explain/v1`, structural plan diffing (`devkit release explain --diff <baseline.json>`), semantic plan test helpers (`assertReleasePlan`, `inspectReleasePlan`) and automatic idempotent mechanical migrations in `devkit consumer-update` ([release-explain-and-migrations.md](../../docs/architecture/release-explain-and-migrations.md)).

#### Quality, dependencies and acceptance
- Add signed GitHub Release `file:` tarball upgrades (`rules.dependencies.tarballs` with Ed25519 `SHA256SUMS.sig` and SHA-256 verification) to `devkit deps upgrade`, with atomic multi-root rollback and `stitchdevkit/quality/passport` validation ([devkit-deps.md](../../docs/architecture/devkit-deps.md)).
- Add automatic desktop-dev stand discovery from `.devkit/dev-stand.json` or `devkit.desktop-dev.ts` to `devkit land apply` (`stand-restart` warnings, fail-closed `stand-declaration-invalid`) ([batch-land.md](../../docs/architecture/batch-land.md)).
- Expand gate declarations, doctor checks, static-site gates and backlog/desktop diagnostics ([release-engine.md](../../docs/architecture/release-engine.md), [static-site-release.md](../../docs/architecture/static-site-release.md), [desktop-dev-supervisor.md](../../docs/architecture/desktop-dev-supervisor.md)).
  - Adds `reads: ['network']` on release gates, `--compiler-memory-mb` on `devkit run`, `devkit doctor` checks `release-build-scripts` and `declaration-layout-migration`, static-site derived gates (`gate: { packageScripts, passport }`), paired-source backlog checks (`devkit quality backlog --source <dir>`) and `launchServicesFailures` in desktop bundle swaps.
- Add packed-archive CLI acceptance coverage for `devkit release gate`, `devkit deploy --local`, mutating `devkit dev` systemd commands, two-version distinct-code dual-install delegation and packaged `apps-install` argv, uid and authority boundaries ([consumer-adoption.md](../../docs/architecture/consumer-adoption.md)).

### Changed

- Build Next.js releases in a project-scoped stable workspace (`<runtimeRoot>/build-workspace`) ([release-acceleration.md](../../docs/architecture/release-acceleration.md)).
  - Serializes builds under `<runtimeRoot>/.build-workspace.lock` and transfers built outputs into `releases/<sha>`, keeping webpack and Turbopack persistent caches warm across revisions and lockfile updates without changing the `exact` cache policy.
- Cache unchanged unit files, passports, presentation asset digests and `deployment-roots.json` via `lstat`/`realpath` stat fingerprints in node observation readers, cutting warm snapshot discovery latency by over 20x while surviving corrupt observation indexes ([node-contract.md](../../docs/architecture/node-contract.md)).
- Reuse green `execution: 'source'` gate runs already proved on the same commit tree during direct releases and share one measured memory-weighted compiler-place pool across every process of a `devkit run` run ([release-acceleration.md](../../docs/architecture/release-acceleration.md), [shared-run-admission.md](../../docs/architecture/shared-run-admission.md)).
- Verify first consumer installations using the repository's `.devkit/gate.json` or derived default `check`/`test` scripts, prefix `managed-application-components-without-runtime`, and clarify `deps-upgrade-rolled-back` diagnostics ([consumer-adoption.md](../../docs/architecture/consumer-adoption.md)).
- Decompose oversized modules, consolidate duplicated primitives and bring all architecture specs up to `0.310.0` ([runtime-generation.md](../../docs/architecture/runtime-generation.md)).
  - Splits `public-changelog.ts`, `managed-application-role-components.ts` and `managed-application-release-schema.ts`, consolidates duplicated schema, POSIX path and gate-naming primitives into single canonical sources, and adds or updates [devkit-cli.md](../../docs/architecture/devkit-cli.md), [devkit-deps.md](../../docs/architecture/devkit-deps.md), [quick-run.md](../../docs/architecture/quick-run.md), [launch-diff.md](../../docs/architecture/launch-diff.md), [node-contract.md](../../docs/architecture/node-contract.md) and [release-explain-and-migrations.md](../../docs/architecture/release-explain-and-migrations.md).

### Fixed

- Prevent standby candidate cleanup failures after a final generation is already serving from rolling back or stopping the serving release, recording the error on `processActivation.cleanupFailure` with a summary warning ([traffic-switch.md](../../docs/architecture/traffic-switch.md)).
- Enforce wire service collision checks in systemd mode and emit declared static `process.environment` directives ([runtime-generation.md](../../docs/architecture/runtime-generation.md)).
  - Runs shared `validateResolvedWireServices` (`socketEnvironment` collisions and `runtimeStatePaths` exclusion) in `writeWireKitDescriptors` for systemd-bound projects, and renders static `process.environment` pairs directly as `Environment=` directives in revision-bound units.
- Replace GNU-specific `date +%s%3N` calls in scheduled-role unit hooks and GitHub Actions templates (`devkit-release.yml`, `release-watch.yml`) with `$(($(date +%s%N)/1000000))` to avoid the `uutils coreutils 0.10.0` leading-zero formatting bug.
- Harden `devkit run` OOM reporting, shard sizing, scope teardown and build-directory quota trimming ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md)).
  - Reports `run-memory-exceeded:` with `oom-kill` (including systemd 259 journal wording), sizes `devkit run --shards auto` from envelope and measured shard peaks, accepts empty-cgroup `failed/failed` scopes as terminal and retains builds younger than 30 minutes inside the build directory quota.
- Harden systemd stand observation, scheduled-role log namespaces and unreadable-supervisor waits ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md), [dev-stands.md](../../docs/architecture/dev-stands.md)).
  - Waits in line with `stand-state-unreadable` when systemd cannot be read for a memory pause, records scheduled-role `LogNamespace` in `operator.log.namespace`, reports armed DEV stand timers as `scheduled` (`timer unknown` when unreadable), reserves infrastructure unit names in discovery and reports stand logs by unit output target.
- Prevent `devkit deps upgrade` version downgrades via `bun.lock`, honour `.npmrc`/`bunfig.toml`/env registries and `minimumReleaseAge` fail-closed, hold 404 packages instead of aborting, and roll back only changed manifests/lockfiles on install failure ([devkit-deps.md](../../docs/architecture/devkit-deps.md)).
- Retry idempotent `gh` calls and status-less Go/`gh` network transport errors in library releases and workflow queries, keep root causes in `describeFailure` and prevent cyclic-cause recursion in `node-epoch` ([release-library.md](../../docs/architecture/release-library.md)).
- Fix `devkit dev` subprocess loading, `devkit doctor` dual-install recognition, `deployment-register` target-root isolation and backlog path resolution ([dev-stands.md](../../docs/architecture/dev-stands.md), [consumer-adoption.md](../../docs/architecture/consumer-adoption.md)).
  - Evaluates `devkit.dev.ts` in the bounded `bun` subprocess on every `devkit dev` surface, recognises `prepared-declaration` layouts without `runner.ts`, resolves `deployment-register` via `defaultHostAppsCatalogFile()` under `DEVKIT_NODE_ROOT`, and resolves single-package relative evidence paths in backlog checks.

## 0.309.1 — 2026-12-07

Fixes compiled host devkit-dev and devkit dev evaluation of external devkit.dev.ts files that import repository node_modules packages.

### Fixed

- Evaluate `devkit.dev.ts` inside a bounded external `bun --no-env-file` subprocess when invoked from the compiled standalone host binary (`/usr/local/bin/devkit-dev` or `devkit dev`) ([systemd-migration.md](../../docs/architecture/systemd-migration.md)).
  - Resolves bare package imports (such as `dotenv`, `stitchdevkit/release`, and workspace packages) against the repository's own `node_modules` instead of the compiled binary's virtual `/$bunfs/` bundle.
  - Transfers the evaluated declaration through a bounded private temporary file so configuration `console.log` output cannot corrupt JSON transport, while preserving cross-realm `DevStandRunnerRefusal` codes and newer-schema version upgrade hints.

## 0.309.0 — 2026-12-07

Expands managed release presets and fleet parity, adds host defaults and global devkit-dev CLI, and observes systemd dev stands in host-apps-snapshot.

### ⚠️ Breaking changes

**Who must act:** Consumers using `nextAppRole`, `bunApiRole` under `systemd`, or host-level `devkit-dev` defaults and new strict host schemas

- Switch `nextAppRole` default launch from `.next/standalone/server.js` to `next start` (`node_modules/.bin/next`) and replace default `runtimeStatePaths` when overridden ([CONSUMER_BREAKING_CHANGES.md](./CONSUMER_BREAKING_CHANGES.md), [managed-application-runtime.md](../../docs/architecture/managed-application-runtime.md)).
  - Defaults `entrypoint` to `<dir>/node_modules/.bin/next` and `args` to `['start']`; pass `standalone: true` to keep `.next/standalone/server.js`, or pass explicit `entrypoint`/`args` (and explicit `interpreterArgs: ['--bun']` / `runtime.launcherArgs` when Bun mode is needed).
  - Passing `runtimeStatePaths` replaces the default `['.next/cache', '.next/server/route-cache']` list instead of appending to it; include `<dir>/.next/server/route-cache` explicitly when overriding.
- Refuse PM2-only fields (`stopExitPolicy`, `exclusive.stopExit`, and `restart`) in `bunApiRole` and `nextAppRole` when resolved to `mode: 'systemd'` ([CONSUMER_BREAKING_CHANGES.md](./CONSUMER_BREAKING_CHANGES.md), [managed-application-runtime.md](../../docs/architecture/managed-application-runtime.md)).
  - `mode` defaults to `'systemd'` when `unit` is declared and `'pm2'` otherwise; `exclusive` / `exclusiveResource` remain optional (`undefined` by default).
- Upgrade host-installed `stitchdevkit` (`devkit update`) before adopting new strict host-read fields, `/etc/stitchdevkit/dev-stand-defaults.json`, global `devkit-dev`, or hybrid systemd dev-stand observation ([CONSUMER_BREAKING_CHANGES.md](./CONSUMER_BREAKING_CHANGES.md), [systemd-migration.md](../../docs/architecture/systemd-migration.md)).
  - Ensures host surfaces accept `RuntimeResourceBudgetSchema.cpuPercent` up to `400`, optional `scripts.lifecycle`, target-scoped `<targetId>:VARIABLE` port keys, `dev-stand-host-defaults/v1`, `/usr/local/bin/devkit-dev` / `devkit dev`, and `host-apps-snapshot/v2` dev-stand merging before projects rely on them.

### Added

#### Managed release presets and fleet parity

- Expand `defineManagedApplicationRelease`, role presets, and `devkit-release` for multi-role monorepos across both `systemd` and `pm2` supervisors ([managed-application-runtime.md](../../docs/architecture/managed-application-runtime.md)).
  - Supports external entrypoints and explicit `launcherArgs` (such as `['--bun']`) in `systemd` unit rendering, per-role `stopTimeoutMs`, a raised 400% CPU budget cap, optional `scripts.lifecycle`, optional `exclusive`/`exclusiveResource` on `bunApiRole`, target-scoped `<roleId>:PORT` `environmentNames.ports` when sibling roles share `PORT`, custom `logs` (auto-merged into `stateDirectories`), PM2 `restart` policy, per-role and per-part `resourceLimits`, `universalGates`, and selective `universalProbes` / `componentProbes`.
  - Wires `wireServices` and per-process `statePathsEnv` uniformly for both `pm2` and `systemd` roles in `defineManagedApplicationRelease`.
  - Adds canonical `releaseDeployConfig` loading and verified npm dual-install delegation in `devkit-release` (`release-runner-delegation.ts`).

#### Host defaults, shared runtime selection, and global devkit-dev

- Add `/etc/stitchdevkit/dev-stand-defaults.json` (`dev-stand-host-defaults/v1`) managed by `node-policy` (`show`, `check`, `write`) and consumed by `devkit-dev` (`explain`, `apply`, `up`, `restart`, `status`) with strict `O_NOFOLLOW` reading and CLI-override precedence ([systemd-migration.md](../../docs/architecture/systemd-migration.md)).
  - Allows flagless `devkit-dev status` on root-owned repositories via consensus `User=`/`Group=` inference from owned installed units and read-only `uid=0` fallback, while keeping mutating commands fail-closed when neither defaults nor `--user`/`--allow-root` are provided and preflighting `restart` before stopping any unit.
  - Selects shared accessible executables across four ranked tiers (`preferredBinDirs`, standard shared directories such as `/usr/local/bin`, other accessible `PATH` entries, and `/root` last) while verifying every intermediate symlink hop for non-root target traversal.
- Install `devkit-dev` as a global host command in `NODE_COMMANDS` and add the `devkit dev` subcommand in `devkit` (`multicall-cli.ts`, `devkit-cli.ts`) ([systemd-migration.md](../../docs/architecture/systemd-migration.md)).
  - Supports executing the compiled host binary across external repositories without physical package-root mismatch refusals, normalizes cross-realm `DevStandRunnerRefusal` errors structurally, and emits actionable version hints when a repository uses a newer `stitchdevkit` schema.

#### Managed systemd dev-stand observation

- Observe managed `systemd` dev stands inside `host-apps-snapshot/v2`, `apps list`, and `host-apps-presentation-asset-read` on Linux hosts with `'systemd'` in `adapters` ([host-apps-operator.md](../../docs/architecture/host-apps-operator.md), [dev-stands.md](../../docs/architecture/dev-stands.md)).
  - Discovers units strictly from `dev-stands.json` (`kind: 'systemd'` roles) and `[X-StitchDevKit-DevStand]` unit files on both hybrid `mode: 'pm2'` (`adapters: ['pm2', 'systemd']`) and `mode: 'systemd'` nodes, excluding foreign units, symlinks, reserved infrastructure prefixes, and `permanentServices.units`.
  - Populates `identity.projectId`, `repositoryId`, `presentation`, cgroup metrics with `withHostAppsCpuWarmup`, honest `running`/`stopped`/`missing`/`failed`/`starting`/`degraded`/`observer-unknown` states, and `null` `pid`/`uptimeMs` for inactive units without mutating `revisionSha256` or `catalogRevision`.
  - Updates `hostAppsDoctor` (`apps doctor`) to accept `stopped` development rows while continuing to degrade on `failed`/`missing` dev rows and `stopped` production rows.

### Fixed

- Measure build-directory quota age from the most recent modification inside each entry's subtree instead of only its top-level `lstat().mtimeMs`, and name removed entries in the quota report ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md)).
  - Prevents incremental builds that write into nested output trees from being evicted as oldest when another run of the same project finishes, without following symlinks or crossing mount boundaries.
  - Fails closed for the directory if age scanning exceeds its time budget, leaves unreadable entries untouched, subtracts concurrently vanished entries, and names removed entries inline (bounded to 8 names plus `+N more`).
- Include `repoRoot/node_modules/.bin` beside role-local `node_modules/.bin` in `devkit-dev` unit `PATH` rendering so hoisted workspace binaries resolve under systemd ([systemd-migration.md](../../docs/architecture/systemd-migration.md)).
- Verify every intermediate symlink hop during `devkit-dev` executable traversal checks so links passing through `/root` or unreadable private directories fail closed for non-root target accounts ([systemd-migration.md](../../docs/architecture/systemd-migration.md)).

## 0.308.0 — 2026-12-07

Adds declared release probes to managed applications alongside derived readiness probes and adds TLS SNI and CA options to HTTP and JSON probes.

### Added

- Accept `project.probes` in `defineManagedApplicationRelease` (`ManagedApplicationProjectShorthand`) and merge declared probes alongside derived role readiness probes ([managed-application-runtime.md](../../docs/architecture/managed-application-runtime.md)).
  - Preserves derived `<role>-readiness` and role-scoped probes without overwriting them, refusing duplicate ids, unknown dependencies, and phase cycles fail-closed through `validateProbes`.
  - Propagates all derived and declared probe ids into `componentGraph.universalProbes`, `planComponentRelease`, and `explainReleaseProject`, binds process-scoped declared probes to the matching role's `runtimeManifest.targets[].probes`, and disables automatic non-HTTP availability exemptions when any `phase: 'public'` probe is declared.
  - Keeps `defineStaticSiteRelease` unambiguous by omitting `probes` from its `project` shorthand in favour of its existing top-level `probes` field.
- Support optional TLS handshake overrides (`tls: { serverName?, certificateAuthorityFile? }`) across `createHttpProbe`, `createJsonProbe`, and `readProbeJson`, plus optional `redirect: 'follow' | 'manual'` on `createHttpProbe` ([managed-application-runtime.md](../../docs/architecture/managed-application-runtime.md)).
  - Enables public HTTPS release verification against either public domains or loopback reverse-proxy listeners with explicit `Host`, SNI `serverName`, and certificate hostname validation, refusing `tls` on non-HTTPS URLs and unreadable CA files fail-closed as `configuration` probe failures.

## 0.307.1 — 2026-12-07

Fixes large npm package lookups in devkit-deps upgrade and adds Prisma 7 workspace cwd and config support to createPrismaMigrationAdapter.

### Fixed

- Resolve clean stable `latest` versions through `GET /<pkg>/latest` before downloading full abbreviated packuments in `devkit-deps upgrade` ([passport.md](../../docs/architecture/passport.md)).
  - Keeps single-version `Accept: application/json` lookups bounded at 2 MiB (`REGISTRY_LATEST_MAX_RESPONSE_BYTES`) so large packages such as `@prisma/client` resolve without downloading >32 MiB packuments.
  - Falls back to the abbreviated packument `GET /<pkg>` (raised from 32 MiB to a bounded 128 MiB cap via `REGISTRY_PACKUMENT_MAX_RESPONSE_BYTES`, stripping unused fields with `z.object`) when `latest` is prerelease, deprecated, oversized, mismatched, or unsupported (`400`/`404`/`405`/`406`/`501`), while failing fast on auth/server/network errors and aborted signals.
  - Refreshes cached metadata once in `evaluateOutdatedRows` when `bun outdated` reports a `latest` version absent from a lightweight `/latest` cache entry.
- Support Bun workspace monorepos and Prisma 7 configuration files in `createPrismaMigrationAdapter` ([migration-safety.md](../../docs/architecture/migration-safety.md)).
  - Adds optional repository-root-relative `cwd` (including `'.'` to pin execution to the release root) and `config` (`--config`) fields to `PrismaMigrationAdapterInputSchema`, rewriting `--schema` and `--config` relative to the effective working directory while keeping `migrationsRoot` release-root-relative.
  - Auto-discovers a workspace database package strictly below `releaseRoot` when `cwd` is omitted by probing `node_modules/.bin/prisma`, standard Prisma 7 config filenames (`prisma7.config.*`, `prisma.config.*`, `.config/prisma*`, and index forms), or an explicit config's owning `package.json`, with fail-closed `realpath` containment inside `releaseRoot`.

## 0.307.0 — 2026-12-07

Adds systemd-first production and dev tooling, role presets, devkit-dev and devkit-deps CLIs, Prisma adapter, cached reads, and stitchkit 0.140.0.

### ⚠️ Breaking changes

**Who must act:** Consumers bundling `stitchdevkit/release` or adopting `stitchkit-consumer-contract.grit`

- Raise the minimum bundled `stitchkit` floor (`RELEASE_STITCHKIT_RANGE`) from `>=0.138.1 <1` to `>=0.140.0 <1` and upgrade the bundled pin to `stitchkit@0.140.0` ([CONSUMER_BREAKING_CHANGES.md](./CONSUMER_BREAKING_CHANGES.md), [release-suite.md](../../docs/architecture/release-suite.md)).
  - Delegates macOS `renameatx_np` bundle swaps and ordered LaunchServices `lsregister -u`/`-f` registration across `host-apps/macos-bundle`, `desktop/desktop-release`, and `desktop-dev/bundle-swap` to `stitchkit/service-host/macos`.
- Extend `stitchkit-consumer-contract.grit` (`packages/sdk/quality/plugins/stitchkit-consumer-contract.grit`) to refuse handwritten `renameatx_np` FFI symbol entries and hardcoded `LaunchServices.framework/.../lsregister` paths ([quality-adoption.md](../../docs/architecture/quality-adoption.md)).

### Added

#### Systemd-first production and development

- Add end-to-end `systemd` parity with PM2 across `defineManagedApplicationRelease`, `createSystemdSupervisor`, and `release-memory/v1` while keeping PM2 fully supported ([systemd-migration.md](../../docs/architecture/systemd-migration.md), [managed-application-runtime.md](../../docs/architecture/managed-application-runtime.md), [shared-run-admission.md](../../docs/architecture/shared-run-admission.md)).
  - Adds `runtimeStatePaths` and role-level `dependsOn` to `defineManagedApplicationRelease`, fixes Linux DAC traversal (`0o751`) and ownership (`chown` + `0o750`) for non-root `systemd` units in `materializeRuntimeState`, adds `LogNamespace=` and `systemctl cat` resolution of `StandardOutput=append|file|truncate` in `systemd-driver.ts`, and exports `DEFAULT_MANAGED_LOG_LIFECYCLE` / `ManagedLogLifecycleSchema` from `stitchdevkit/release/adapters`.
  - Enables `process.dependsOn` for `systemd`, emitting canonical sorted `After=<depUnit>` directives in revision-bound unit files and enforcing wave-ordered `stop`, `start`, and two-phase rollback recovery via `processStopWaves`.
  - Extracts a shared supervisor-agnostic `target-binding-handoff.ts` state machine (shared with `createPm2TargetBindingHandoff`) and exports `createSystemdTargetBindingHandoff` plus `systemdTargetBindingHandoff` wiring for `zero-downtime` `systemd` releases.
  - Extends `release-memory/v1` and `release-memory-pause/v1` with `pauseSystemd`, `keepSystemd`, `systemdSlice`, and `standKinds` so shared development hosts can pause and restore `systemd` stands in hybrid or completely PM2-free configurations (`node-policy`, `admitRunPlaceHeadroom`, `stand-pauses`, `status`).
  - Publishes the five-phase client migration guide ([systemd-migration.md](../../docs/architecture/systemd-migration.md)) and runnable reference example `examples/bun-systemd-nextjs-release.ts`.
- Add the typed repository-level DEV launcher (`defineDevStand` in `stitchdevkit/release` and `devkit-dev` CLI binary) over `systemd` (`dev-stands.slice`) without hand-written unit files ([systemd-migration.md](../../docs/architecture/systemd-migration.md)).
  - Provides `explain`, `apply`, `up`, `down`, `restart`, `status`, `logs`, and `remove` with automatic config discovery (`devkit.dev.ts`), `[X-StitchDevKit-DevStand]` ownership fencing across all mutations and lifecycle commands, `O_NOFOLLOW` and `envFile`/`executable` symlink checks, wave-ordered start/stop, locked `release-memory.json` sync, `outside-queue.json` cgroup verification (`dev.slice/dev-stands.slice`), and runnable example `examples/bun-dev-stand.ts`.

#### Role presets, profiles, dependencies, and defaults

- Add composable role presets (`bunApiRole`, `nextAppRole`, `telegramBotRole`), deploy profile auto-resolution, per-role selective `componentGraph`, and PM2 releases without `ecosystem.config.cjs` ([managed-application-runtime.md](../../docs/architecture/managed-application-runtime.md)).
  - Exports `loadReleaseProfile` and `resolveReleaseProfilePath`, adds `devkit-release --profile/--env` (preserved across `devkit-run` re-entry in `runner-run-place.ts`), and supports both `pm2` and `systemd` supervisors.
- Add `createPrismaMigrationAdapter` and `DEFAULT_PRISMA_UNSAFE_SQL_PATTERN` to `stitchdevkit/release/adapters` ([migration-safety.md](../../docs/architecture/migration-safety.md)).
  - Infers `migrationsRoot` from `schema`, invokes `bun x --no-install prisma migrate status`, validates `databaseUrlEnv` fail-closed, strictly parses unapplied migration blocks, rejects failed/diverged states, and updates `examples/bun-pm2-prisma-nextjs-release.ts`.
- Make `.devkit/gate.json` optional in `devkit-verify --gate .`, `devkit-doctor`, and `consumer-update` via `resolveConsumerGateDeclaration` ([consumer-accountability.md](../../docs/architecture/consumer-accountability.md)).
  - Derives a deterministic wave gate from `package.json` (`db:generate` → parallel `check` + `lint` + deduplicated `bun devkit-quality check` for non-minimal `.passport.json` → `test` → `build`) when `.devkit/gate.json` is absent while keeping an explicit `.devkit/gate.json` authoritative and fail-closed.
- Add the built-in `devkit-deps upgrade` CLI (`--dry-run`, `--json`, `--cwd`) and declarative `.passport.json` dependency pins (`rules.dependencies.pin`) validated by `devkit-quality check` and `devkit-doctor` ([passport.md](../../docs/architecture/passport.md)).
  - Supports both workspace monorepos and single-package repositories, skips prerelease and deprecated registry versions, preserves range prefixes and exact `stitchdevkit` pins, leaves `peerDependencies` untouched, verifies `bun outdated` stdout, and enforces `realpath` workspace containment.

### Fixed

- Cache parsed `node-release-observation/index.json` state by `lstat` fingerprints in `node-read-service` and bound retained index size to 4 MiB ([release-observation.md](../../docs/architecture/release-observation.md)).
  - Adds a single-lock `reconcileAndRead` path, replaces double `JSON.stringify` diffing with explicit mutation tracking across all state write sites, and cleans up expired `source-evidence` files when byte retention trims old records.
- Propagate declared `releaseContent`, `releaseIntent`, `actor`, and `attemptNumber` from sibling runs into `github-release` entries in `publication-coordination/v1` ([release-observation.md](../../docs/architecture/release-observation.md)).
  - Inherits metadata from both `verified` and still-`running` siblings of the same `(projectId, packageName, sha, version)`, folds enriched payloads into `transitionKey` to prevent evidence collisions on retries, and prevents `runs-read` tail folds from downgrading declared content or known actors.
- Eliminate macOS LaunchServices `DEAD` bundle leaks across `prepareDesktopUpdate`, `host-apps/macos-bundle`, and `desktop-dev/bundle-swap`.
  - Unpacks temporary desktop archives under `unpacked.noindex` with `forgetUnpackedBundles` cleanup, moves `StitchDevKit.app` staging to `~/Library/Caches` via `replaceAppBundle`, and calls `forgetRegistration` before removing displaced dev bundles with `STITCHKIT_DISABLE_HOST_LSREGISTER=1` test isolation.
- Include declared `deployment-roots.json` entries and `accepted: true` checkpoints in `readNodeTargets` (`node-targets-read`) before first activation ([release-observation.md](../../docs/architecture/release-observation.md)).
  - Emits `targets: []` and the declared `repositoryId` from `release-content/v1` so early pre-activate deployment failures are recognized by owner lineage readers rather than quarantined.
- Add `adoptedRuntimeStatePaths` to `PredecessorStopPolicyAdoptionSchema` for legacy Next.js PM2 predecessors and improve `deploy verify` failure diagnostics ([runtime-generation.md](../../docs/architecture/runtime-generation.md)).
  - Verifies adopted runtime state paths cryptographically during predecessor transition, adds a non-blocking `nextjs-runtime-contract` warning check to `devkit-doctor` and `release:check`, and correlates `--invocation-id` so `deploy` prints clear one-line verification failure reasons.

## 0.306.3 — 2026-12-06

Allows static file targets from served parts in hybrid managed releases and recognizes library release declarations in devkit-doctor.

### Fixed

- Allow `defineManagedApplicationRelease` to declare served static parts (`serving` and optional `targetId` on `ManagedApplicationPartSchema`) alongside `systemd` or `pm2` process targets ([managed-application-runtime.md](../../docs/architecture/managed-application-runtime.md), [static-site-release.md](../../docs/architecture/static-site-release.md)).
  - Emits `kind: 'static'` runtime targets from served `application.parts` into `runtimeManifest.targets`, admits them in `application.routes` and `declaredPortsByVariable` (`runPreDeployChecks`) for portless passport sites while still failing closed on non-static portless sites (`runtime-placement-incomplete`) and ported static sites (`runtime-placement-unreadable-role` / `runtime-route-static-port`).
  - Updates `validateRuntimeManifest` (`packages/sdk/release/src/contract/project-validation-runtime.ts`) to allow `static` targets alongside supervised process targets while keeping `static-supervisor-serves-static-targets` under the `static` supervisor and `static-target-needs-static-supervisor` for static-only manifests under a process supervisor.
  - Validates served part declarations fail-closed (`targetId` without `serving`, `serving.root` outside part `outputs`, static target collisions with application roles or other parts) and stops `resolveEpochSubject` (`packages/sdk/release/src/epochs/subject.ts`) from misclassifying `static` targets as `docker` in `unreadTargets`.
- Recognize `stitchdevkit/release/library` `LibraryReleaseDeclaration` modules in `devkit-doctor` operational checks (`packages/sdk/src/doctor-operational-checks.ts`) ([consumer-adoption.md](../../docs/architecture/consumer-adoption.md)).
  - When `scripts/releases/declaration.ts` (or another resolved release module) imports cleanly with no app release export and either exports a `LibraryReleaseDeclaration` object or exports a factory function with a static `stitchdevkit/release/library` import, `operationalChecks` records a passing `release-engine` check instead of failing app-only `release-observation`, `runtime-manifest`, and `host-apps-registration` checks.
  - Keeps syntax errors, import-time throws, invalid app project exports, commented-out imports, and unrelated modules strictly fail-closed.

## 0.306.2 — 2026-12-06

Allows candidate gate proofs for minimal client passports without a Quality witness and checks DevKit versions on unwitnessed gate reuse.

### Fixed

- Allow `candidateGateProof` and `assertNamingGateProven` to admit commits with a minimal identity/presentation `.passport.json` when `attestation.quality.witnessed` is `false` ([product-release.md](../../docs/architecture/product-release.md), [consumer-adoption.md](../../docs/architecture/consumer-adoption.md)).
  - Reuses the single `classifyQualityPassportText` classifier from `packages/sdk/src/doctor-project-checks.ts` against the candidate commit's own `.passport.json` git blob (refusing symlinks, non-regular entries, oversized blobs, and working-tree tampering) and resolves the attested DevKit version fail-closed from `stepResults[].devkitVersion` and the new optional top-level `devkitVersion` field recorded by `verifySelf` on schema 3 `GateAttestationSchema`, refusing `devkit-unknown` or `devkit-changed` on missing, truncated, unknown, or conflicting versions while keeping `own-private` and `rules`-bearing passports strictly Quality-witnessed.
  - Enforces the same DevKit version match for unwitnessed attestations in `gateReuseRefusal` (`packages/sdk/src/gate-attestation.ts`) and refuses `'unknown'` DevKit step reuse in `planStepReuse` (`packages/sdk/src/accountability/step-reuse.ts`) so `devkit-verify --gate .` re-runs after DevKit upgrades or on versionless legacy attestations.

## 0.306.1 — 2026-12-06

Activates Linux update timers on install, aligns doctor checks with minimal client passports, and fixes retired handoffs in local gates.

### Fixed

- Start and verify `stitchdevkit-apps-update.timer` when activating systemd in `prepareLinuxServices` (`packages/sdk/release/src/host-apps/install/linux-units.ts`) ([host-apps-operator.md](../../docs/architecture/host-apps-operator.md)).
  - Runs `systemctl start stitchdevkit-apps-update.timer` after `daemon-reload`, polls `systemctl show` fail-closed (`node-update-timer-activation-failed`) for `ActiveState=active`, populates `HostAppsInstallReceipt.updateScheduler` (`manager: 'systemd'`, `status: 'scheduled' | 'projected'`), and stops a newly created timer before unlinking its unit file if a fresh install rolls back.
- Align `devkit-doctor` `quality-gate` witness checks with minimal identity/presentation `.passport.json` files (`packages/sdk/src/doctor-project-checks.ts`) ([consumer-adoption.md](../../docs/architecture/consumer-adoption.md)).
  - Passes `quality-gate` when a fresh current-schema gate attestation exists and `.passport.json` is accepted as a minimal identity/presentation passport without local `rules`, while keeping both a current gate attestation mandatory and `devkit-quality check` witnessing mandatory for `own-private` and `rules`-bearing passports.
- Support retired-deployment handoffs in local release gates and isolate unit tests from ambient handoff inheritance ([artifact-channel.md](../../docs/architecture/artifact-channel.md), [host-apps-operator.md](../../docs/architecture/host-apps-operator.md)).
  - Binds materialized retired-deployment handoffs to the canonical gated checkout via `DEVKIT_RETIRED_DEPLOYMENT_HANDOFF_REPOSITORY_ROOT` (`RETIRED_DEPLOYMENT_HANDOFF_REPOSITORY_ROOT_ENV`), ignoring out-of-scope ambient handoffs in `readRetiredDeploymentHandoff`, `resolveDeploymentPredecessorCommit`, and `runArtifactPublicationGate` so nested unit tests on synthetic Git repos do not connect to live nodes or require `env: {}`, and adds optional `retiredHandoff: 'omit'` on component gate declarations.
  - Exports `probeRetiredDeploymentHandoff` (with optional `runtimeRoot` for node-assigned roots) and `withMaterializedRetiredHandoff` from `stitchdevkit/release`, adds `retiredDeploymentHandoff` probing to `executeReleaseGates` and `executeEveryReleaseGate`, and enables headless retirement probing in local `runner gate` runs (`gate [--local]`) while keeping active HTTP 502/503 deployments fail-closed.

## 0.306.0 — 2026-12-06

Adds retired-deployment handoffs, host-apps bootstrap, Astro and TS 7 checks, onboarding fixes, actor lookup, publication guards, and short names.

### Added

- Guard `conductPublication` and `runLibraryRelease` against `publication.identity.projectId` drift from the checkout's canonical passport project before stage 1 ([release-library.md](../../docs/architecture/release-library.md), [passport.md](../../docs/architecture/passport.md)).
  - Reads committed `.passport.json` blobs via isolated `git` (refusing symlinks, non-regular entries, invalid JSON/identity, and missing `repositoryRoot`), or resolves a paired sibling checkout whose `.passport.json` declares `source.repositoryId` for public sources without their own passport, failing closed with `publication-project-id-mismatch` or `publication-project-id-companion-conflict` while leaving isolated passport-free public checkouts working.
- Add optional visual-only `presentation.shortName` (`ProjectPresentationShortNameSchema`) to `ProjectPresentationSchema` in `stitchdevkit/quality/passport` ([passport.md](../../docs/architecture/passport.md), [CONSUMER_BREAKING_CHANGES.md](./CONSUMER_BREAKING_CHANGES.md)).
  - Accepts `1..32` characters with no leading/trailing whitespace, slashes, or control/invisible format/line-separator characters, permits any non-empty combination of `icon`, `asset`, and `shortName`, rejects values repeating `identity.productName` or the effective project key in `refinePassport`, and leaves `HostAppRow.presentation` absent when only `shortName` is declared.
- Add verified retired-deployment handoffs across `deployment-retire` → `apps deployment-root-relocate` → `deploy` so `devkit-artifact-gate` and consumer predecessor source gates do not deadlock when a relocated deployment is intentionally offline ([host-apps-operator.md](../../docs/architecture/host-apps-operator.md), [artifact-channel.md](../../docs/architecture/artifact-channel.md)).
  - Records optional `retiredReleaseSha` and `retiredRuntimeRoot` in `DeploymentRetirementSchema`, capturing them from `unregisterHostAppsDeployment` and persisting them in the retirement tombstone (preserving provenance across partial failures and idempotent re-retires, with a verified `product-release-registry.json` fallback for pre-`0.306.0` tombstones).
  - Adds read-only `apps deployment-retirement-state` and `apps deployment-retired-manifest` commands enforcing strict non-symlink containment, bounded file reads, pre-activation checkpoint awareness before `<runtimeRoot>/current` exists, and explicit refusal when a manifest was not copied from the retired root.
  - Exports `RETIRED_DEPLOYMENT_HANDOFF_ENV`, `RetiredDeploymentHandoffSchema`, `readRetiredDeploymentHandoff`, `verifyRetiredDeploymentHandoff`, and `resolveDeploymentPredecessorCommit` from `stitchdevkit/release`, wiring handoff issuance across direct, local, dispatched (`runner gate --evidence-out`), and producer builds while keeping active HTTP 502/503 outages strictly fail-closed.
- Add single-command host-apps bootstrap (`contrib/install.sh --bootstrap-host-apps`) and extend `devkit-apps-install` with `--help`, repeatable `--observed-pm2-scope`, and inline update-source flags ([host-apps-operator.md](../../docs/architecture/host-apps-operator.md)).
  - Accepts `--observed-pm2-scope <abs-path[:uid]>`, `--github-releases <owner/repo>`, `--update-public-key <file>`, and `--update-root-public-key <file>`, validating scopes, key files, and mutually exclusive update flags fail-closed before mutating host files, rejecting duplicate normalized POSIX scope paths, and installing and enabling the host-apps surface in one POSIX-safe pass.
- Add Astro (`astro:*`) built-in import support in `import-boundary` and TypeScript 7 (`tsgo`) `contentMappers` (`--runExternalCode`) support in `typescript-coverage` for `devkit-quality check` ([quality-adoption.md](../../docs/architecture/quality-adoption.md)).
- Add application release onboarding improvements across `devkit-doctor`, `defineReleaseDeployConfig`, and runnable examples ([consumer-accountability.md](../../docs/architecture/consumer-accountability.md), [release-adoption.md](../../docs/architecture/release-adoption.md), [product-release.md](../../docs/architecture/product-release.md)).
  - Recognizes `scripts/releases/` and explicit root `package.json` `stitchdevkit.releaseModule` paths (fail-closed on invalid or escaping paths), accepts minimal client-source `.passport.json` files, infers omitted `componentGraph.components[].outputs` from matching `processes[].outputs` in `defineReleaseDeployConfig`, adds the `application-versioning` single-version CalVer check for `kind: "application"` units, and adds the runnable `examples/bun-pm2-prisma-nextjs-release.ts` reference.
- Resolve `ReleaseActor.model` from the bounded tail of Antigravity CLI `transcript.jsonl` logs in `resolveReleaseActor` and `resolveReleaseActorAsync` when higher-precedence explicit, environment, or StitchMux whois signals omit `model` ([release-observation.md](../../docs/architecture/release-observation.md)).

### Fixed

- Retry `nodeUpdateStage` with bounded retries when GitHub `/releases/latest` briefly serves a cached previous version right after `publish-release` ([release-library.md](../../docs/architecture/release-library.md)).

## 0.305.0 — 2026-12-06

Adds root relocation, remote devkit run wrapper, safe retirement data removal, dotenv isolation, forward-compatible journal reads, and stitchkit 0.138.1.

### ⚠️ Breaking changes

**Who must act:** Consumers bundling `stitchdevkit/release` or `stitchdevkit/release/contracts`

- Raise the minimum bundled `stitchkit` floor (`RELEASE_STITCHKIT_RANGE`) from `>=0.136.8 <1` to `>=0.138.1 <1` and upgrade the bundled pin to `stitchkit@0.138.1` ([CONSUMER_BREAKING_CHANGES.md](./CONSUMER_BREAKING_CHANGES.md), [release-suite.md](../../docs/architecture/release-suite.md)).
  - Replaces the local `process-instance-contract.ts` parity copy with browser-safe `ProcessInstanceSchema` imported directly from `stitchkit/primitives`.
  - Runtime JavaScript for `stitchdevkit/release/contracts` now imports `ProcessInstanceSchema` from `stitchkit/primitives`, while packed `.d.ts` declarations remain dependent solely on `zod` with zero `node:*`, `Bun`, `process`, or native imports ([release-observation.md](../../docs/architecture/release-observation.md)).

### Added

- Export `wrapRemoteDevkitRun`, `isRemoteDevkitRunUnavailable`, `RUN_REFUSED_EXIT`, and `COMMAND_NOT_STARTED_PREFIX` from `stitchdevkit/release/run-observation` ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md)).
  - Builds one POSIX-safe subshell that locates `devkit` or `devkit-run` across `PATH`, `/usr/local/bin`, and `$HOME/.local/bin`, isolates the payload inside `/bin/sh -c --` so inner redirects keep `stdout` free of runner diagnostics, and fails closed with `exit 75` and `command not started: …` without bypassing the queue when DevKit is missing.
  - Classifies `RUN_REFUSED_EXIT` (`75`) or non-zero exits carrying a line beginning with `COMMAND_NOT_STARTED_PREFIX` (supporting both `string` and `Uint8Array`/`Buffer` `stderr` and `{ status }` or `{ exitCode }` shapes) while returning `false` on `0`, `null`, and ordinary command failures.
- Add `apps deployment-root-relocate <project> <deployment> <environment> --to <runtimeRoot>` to relocate a retired deployment's runtime root in `deployment-roots.json` without manual JSON edits ([host-apps-operator.md](../../docs/architecture/host-apps-operator.md)).
  - Serializes under `catalog → deployment-roots → observation-index`, refuses active deployments, foreign root overlaps, protected system, home, and state paths, symbolic links, `.git` checkouts, and foreign or corrupt journals, aligns the inactive observation checkpoint so the next deploy avoids `registration-conflict` and `node-observation-journal-regressed`, and rolls back `deployment-roots.json` if the index write fails.

### Fixed

- Implement fail-closed `--remove-data yes` in the installed `deployment-retire` driver and refuse `removeData: true` before any mutation when a retirement driver lacks `removeData` ([host-apps-operator.md](../../docs/architecture/host-apps-operator.md)).
  - Validates root ownership agreement between `catalog.json` and `deployment-roots.json`, foreign overlaps (including active observation checkpoints), protected system, home, state, and working-directory paths, symbolic links, `.git` checkouts, and DevKit runtime markers before tearing down the deployment, then removes the runtime root and records `dataRemoved: true` (preserving the five-step tombstone with `dataRemoved: false` if a late filesystem failure occurs).
- Skip process teardown for `static` targets in `deployment-retire` (`stopProcesses`) and no-profile preview cleanup fallback while keeping `deployment-retire-stop-unsupported` for unsupported `docker` targets ([host-apps-operator.md](../../docs/architecture/host-apps-operator.md)).
- Clear `routes.json` via `forgetNodeRoutes` inside step `route` immediately after `removeRoute` ([host-apps-operator.md](../../docs/architecture/host-apps-operator.md)).
  - Also clears orphaned entries idempotently when resuming partial retirements whose `completed` list already contains `route`, preventing stale route records from blocking replacement deployments with `domain-ownership-undeclared`.
- Prevent compiled `devkit` (`stitchdevkit-node`) from autoloading `<cwd>/.env` or `<cwd>/bunfig.toml`, and prevent local `devkit-run`, sibling `devkit-*` CLI wrappers, and internal Bun re-entries from autoloading `<cwd>/.env` into child processes ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md)).
  - Disables `autoloadDotenv` and `autoloadBunfig` in `multicall-compile.ts` for compiled `stitchdevkit-node`, updates all packaged `bin` and `entrypoints` shebangs (and the generated updater in `package-updater.ts`) to `#!/usr/bin/env -S bun --no-env-file`, and passes `--no-env-file` on internal Bun re-entry and delegation spawns while preserving explicitly passed caller environment variables and child `bun` `.env` loading.
  - Extends `packed-bin-contract.ts` to accept `#!/usr/bin/env -S bun --no-env-file` alongside `#!/usr/bin/env bun` while still rejecting unflagged `-S`-less arguments, non-bun interpreters, CRLF, and BOMs.
- Separate strict write validation from forward-compatible read schemas for publication and release observation journals and pages within the same `schemaVersion` ([release-observation.md](../../docs/architecture/release-observation.md)).
  - Converts read-side journal, page, event, receipt/log result, and checkpoint schemas (`PublicationRunsPageSchema`, `PublicationRunSearchSchema`, `ReleasePublicationEventSchema`, `NodeReleaseObservationPageSchema`, `NodeReleaseObservationEventSchema`, `ReleaseVerifiedEventV2/V3/V4Schema`, `ReleaseLifecycleEventSchema`, `ApplicationStopReadyEventSchema`, and nested read evidence) from `z.strictObject` to `z.object` so unknown additive fields written by newer releases are stripped instead of failing reads, while keeping fail-closed validation on corrupt JSON, unsupported `eventType`/`schemaVersion`, invalid field types, and identity mismatches.
  - Keeps producer write emitters (`publicationEvent`, `projectVerifiedReleaseEvent`, `projectLifecycleEventFromAttempt`, `projectLifecycleEventFromOperatorOutcome`, `readReleaseContent`, `buildDeployTimingBreakdown`, checkpoint writers), CLI/actor parsers (`parseReleaseActorSpec`, `resolveReleaseActor`), declarations and read inputs, `IndexStateSchema` (`state-newer-than-reader`), and all digest-sealed structures strict (`z.strictObject`).
  - Extends `statableProjectionDigests` in `source-evidence-verification.ts` so `verifyNodeSourceEvidence` verifies records from newer nodes carrying additive fields while staying fail-closed on tampering.

## 0.304.1 — 2026-12-06

Fixes contract type leaks and headroom stand-recovery races, adds stitchmux whois actor resolution, and supports passport-free public library checkouts.

### Added

- Export `resolveReleaseActorAsync` and enrich automatic release actor identity via bounded local `stitchmux whois --local --json` lookup ([release-observation.md](../../docs/architecture/release-observation.md)).
  - Queries `stitchmux whois --local --json` (or positional `<address>` when only `STITCHMUX_ADDRESS` is set) with a bounded timeout and stripped inspector environment, resolving `harness`, `model`, `address`, and `title` while failing open to environment signals on missing binary, timeout, or older peers.
  - Wired across library release, publication conductor, deploy, auto-deploy, and rollback entrypoints without double-querying during deploys.
- Accept an optional explicit `repositoryId` in `readReleaseContent`, `readDeclaredReleaseContent`, `readProductReleaseContent`, and `ConductedPublication`, forwarding `declaration.forge.repository` from `runLibraryRelease` ([product-release.md](../../docs/architecture/product-release.md)).
  - Allows public source checkouts declaring `releaseUnits` in `package.json` to release without committing `.passport.json`; committed passports remain validated fail-closed for JSON syntax, schema, and `repositoryId` agreement, and omitting both fails closed.

### Fixed

- Remove server-only type leaks from `stitchdevkit/release/contracts` declarations so packed `.d.ts` files depend only on `zod` ([release-observation.md](../../docs/architecture/release-observation.md)).
  - Relocated server-only helpers (`releaseDecisionProject`, `assertReleasePlacementComplete`, `resolveBuildResourceLimits`) out of browser-safe contract modules into `project.ts` and `build-resource-policy.ts`, reducing the packed `release-contracts.d.ts` closure from 332 files to 44 files with strictly `zod` as the sole external specifier.
  - Extended the browser-safe export contract suite to verify packed `.d.ts` closures across all browser-safe subpaths with a negative-control regression check.
- Prevent `admitRunPlaceHeadroom` and `createLocalReleaseMemoryReclaimer` from restarting orphaned PM2 stands before measuring memory or admitting heavy runs on cold post-return RSS ([shared-run-admission.md](../../docs/architecture/shared-run-admission.md)).
  - Adopts stopped `pausePm2` stands from exited runs directly into the incoming run's pause hold before removing the dead record, and re-pauses stands started within the 120-second `STAND_WARMUP_MS` window before trusting live memory headroom.
- Prevent `a-release-target-gets-no-forwarded-agent.test.ts` from leaking forwarded OpenSSH agent sockets or empty `.ssh/agent` directories in the account `pw_dir` under OpenSSH 10.1+.
  - Ignores `SIGHUP` in the loopback `ProxyCommand` wrapper and cleans up test-created forwarded sockets and newly created empty `.ssh/agent` directories using the account `pw_dir` independent of `$HOME`.

## 0.304.0 — 2026-12-05

Adds browser-safe release contracts, public changelog gates, release actor and audit metadata, availability policy checks, and check-only selective deploys.

### ⚠️ Breaking changes

**Who must act:** Fleet operators, observation readers, and projects declaring product releases or `zero-downtime` deployments. See [consumer breaking changes](./CONSUMER_BREAKING_CHANGES.md) for the complete migration table.

- Upgrade host-installed `devkit` and observation readers to `0.304.0` before upgrading consumers that emit new additive strict-schema fields or variants (`actor`, `attemptNumber`, `command`, `migrations`, `timing`, `summary`, `provenance.kind: 'auto-collected'`).
  - Older `z.strictObject` readers reject unknown keys on verified events, publication events/runs, release content units, and auto-collected intents when a consumer upgrades ahead of the host or reader.
- Require a plain-text release summary paragraph by default (`summaryPolicy: 'required'`) on product-release changelogs and library release notes ([product-release.md](../../docs/architecture/product-release.md), [release-library.md](../../docs/architecture/release-library.md)).
  - Opt out explicitly with `summaryPolicy: 'optional'` on `ReleaseUnit` (`ReleaseUnitSchema`) or `{ summary: 'optional' }` on `PublicChangelogPolicy` when a repository keeps summary-free notes.
- Block unmeasured `zero-downtime` deployments in `release:check` and `devkit-doctor`, and refuse `availabilityMeasurementNotApplicable` when `targetBindingStrategy: 'zero-downtime'` ([availability-and-switching-policy.md](../../docs/architecture/availability-and-switching-policy.md)).
  - `zero-downtime` always requires `availabilityMeasurement`; `availabilityMeasurementNotApplicable` applies only to non-`zero-downtime` HTTP services to opt out cleanly instead of receiving a non-blocking `warning`, while background workers without HTTP routes pass.
- Extend `PublicationRunsPageSchema` (`publication-runs/v2`) with `status: 'oversized'` when a requested `--max-bytes` response cap cannot fit even one run.
  - Consumers switching exhaustively on `PublicationRunsPage.status` must handle `'oversized'`.

### Added

#### Browser-safe release contracts and verifiers

- Export the zero-Node-import `stitchdevkit/release/contracts` subpath with observation, receipt, publication, target, and live-log schemas plus pure verifiers ([release-observation.md](../../docs/architecture/release-observation.md)).
  - Bundles cleanly for browser runtimes with zero `node:*`, `Bun`, `process`, `Buffer`, or `stitchkit` runtime imports (only `zod`), backed by pure FIPS 180-4 SHA-256 (`sha256-pure.ts`) and pure `canonicalJson`.
  - Adds synchronous `verifyReleaseReceiptEvidence` and Web Crypto `verifyReleaseReceiptEvidenceWeb` supporting `release.verified/v2`, `v3`, and `v4` with historical defaults and five exact refusal codes.
- Add unary `node-release-live-log-read` over `RESIDENT_SOCKET` (`createNodeReleaseLiveLogReader`, `NodeReleaseLiveLogReadInputSchema`) and byte-bounded `--max-bytes` pagination on `readPublicationRuns` / `publication-runs-read` ([release-observation.md](../../docs/architecture/release-observation.md)).
  - Supports `AbortSignal` cancellation, oversized single-line truncation, `PublicationCursorSchema` (`v1` and digest-anchored `v2` cursors), and O(N) byte-exact response sizing.

#### Public changelog standard and GitHub Releases

- Add Keep a Changelog 2.0.0 validation and GitHub Release notes assembly ([release-library.md](../../docs/architecture/release-library.md)).
  - Exports `validatePublicChangelogSection`, `validatePublicChangelogFile`, `buildLibraryReleaseNotes`, and `rewriteChangelogRelativeLinks` across `stitchdevkit/release/artifacts`, `stitchdevkit/release/artifacts/browser`, and `stitchdevkit/release/library`.
  - Enforces canonical section headings (`⚠️ Breaking changes`, `Security`, `Highlights`, `Added`, `Changed`, `Deprecated`, `Removed`, `Fixed`), `#### <Area>` grouping, SemVer version calibre, `**Who must act:**` audience lines, relative link existence, and English-only prose while emitting soft warnings for long headlines and unlinked docs or ADR references.
  - Rewrites relative links outside code blocks and HTML comments to immutable tag-pinned GitHub blob URLs, renders optional install blocks, signed asset checksums with `verifyCommand`, and `**Full Changelog:**` compare links, enforces GitHub's 125,000-byte body ceiling, and adds `releaseTitle` on `LibraryReleaseDeclaration`.

#### Release actor, attempt tracking, and observability audit

- Track release initiator identity (`ReleaseActorSchema`, `parseReleaseActorSpec`, `resolveReleaseActor`) and monotonic `attemptNumber` across deploys, rollbacks, and publications ([release-observation.md](../../docs/architecture/release-observation.md)).
  - Accepts `--actor` and `DEVKIT_RELEASE_ACTOR` with automatic detection for agent sessions, CI workflows, and interactive terminals, and resets `attemptNumber` cleanly after each verified attempt.
- Record operation `command` (`deploy`/`rollback`), rollback metadata, `ReleaseMigrationsAuditSchema`, split `ReleaseTimingBreakdownSchema`, and auto-collected closed `workItems` on attempts, receipts, and events ([release-observation.md](../../docs/architecture/release-observation.md)).
  - Propagates `summary` on `ReleaseUnitContentSchema` and `ReleaseContentSchema` through product and library release payloads, and adds `inspectAvailabilityMeasurementPolicy` and `availabilityMeasurementNotApplicable` alongside `httpAvailabilityMeasurement` ([availability-and-switching-policy.md](../../docs/architecture/availability-and-switching-policy.md)).

### Changed

- Enforce public changelog validation inside `bun run release:readiness` for unpublished versions and delegate DevKit's own GitHub Release body assembly to `buildLibraryReleaseNotes` with `StitchDevKit v<version>` titles.
- Carry full `releaseContent` (including `summary` and markdown notes) from `LibraryReleaseDeclaration` through `conductPublication` into the publication ledger ([release-library.md](../../docs/architecture/release-library.md)).

### Fixed

- Preserve per-stage and total durations across `conductPublication` transitions instead of dropping stage timings before the ledger folds a run ([release-observation.md](../../docs/architecture/release-observation.md)).
  - Ensures failed runs sum completed stages cleanly and paginated tails return `null` instead of a partial duration.
- Allow check-only selective deployments with `components: []` in `CandidateCompositionSchema`, `prepareProductReleaseVersion`, and `prepareDeploymentCandidate` ([selective-publication.md](../../docs/architecture/selective-publication.md)).
  - Skips Keep a Changelog category headings during component note splitting and emits a clean check-only changelog stub without false component refusals.
- Stamp `nodeId: profile.nodeId` on resident `node-release-live-log-read` responses and reconcile resident references lazily only on `unknown-reference`.

## 0.303.2 — 2026-12-05

- Fix macOS `realpath` `EOPNOTSUPP`/`ENOTSUP` failure on existing Unix domain sockets inside `stitchdevkit/release/desktop-dev` (`single-instance.ts`): fall back to canonicalizing `path.dirname(socketPath)` and joining `path.basename(socketPath)` whenever `realpath(socketPath)` returns `ENOENT`, `EOPNOTSUPP`, or `ENOTSUP` (preserving fail-closed rethrow for unrelated filesystem errors and adding optional `resolveRealpath` on `FindSocketListenerOptions`), so `findSocketListener` and `inspectSingleInstance` resolve live socket listeners cleanly on macOS.
- Preserve per-binary entitlements and hardened runtime when `stageBundleBuild` (`stitchdevkit/release/desktop-dev`, `contract.ts`, `bundle-stage.ts`) re-signs `extraBinaries` under a non-ad-hoc `signingIdentity`: add optional `entitlementsPath` (validated absolute) and `hardenedRuntime` (`boolean`) to `DesktopDevExtraBinarySchema` / `DesktopDevExtraBinary`, support optional `hardenedRuntime` (`--options runtime`) on `BundleStageToolPorts['codesignBundle']` and `defaultBundleStageToolPorts`, and forward each extra binary's declared signing options without changing behavior when omitted or under ad-hoc (`'-'`) signing.
- Support untrusted PostgreSQL extensions (such as `pgvector`) in `createPostgresMaintenance().verifyRecovery` under a non-superuser `CREATEDB` role (`postgres-recovery.ts`, `postgres-maintenance.ts`, `docs/architecture/migration-safety.md`): add optional `scratchTemplate` (default `'template0'`, validated non-empty and unpadded) on `PostgresRecoveryDeclaration` / `PostgresMaintenanceDeclaration`, and filter only `COMMENT - EXTENSION` TOC entries via `pg_restore --list` and a private `0600` `--use-list` file inside `withRunScratch` when present, keeping `EXTENSION` entries (so missing untrusted extensions still fail closed) and all user `COMMENT` statements (`TABLE`, `COLUMN`, `FUNCTION`, `SCHEMA`) intact for exact `schemaDigest` verification.
- Support per-package npm provenance source overrides inside `stitchdevkit/release/library` (`LibraryPackage.source`, `ResolvedLibraryPackage.source`, `verifyStage` in `forge-stages.ts`, `resolveLibraryTags` in `release.ts`, `libraryDeclarationRefusal` in `contract.ts`, `docs/architecture/release-library.md`): accept an optional static `TrustedNpmSourceOverride` or resolver callback (`{ context, repository, tag, sha, workflow, package, archivePath, sha256 }`) so independently versioned sibling packages reused from an earlier release tag under a shared tag pass full `npm audit signatures` and SLSA v1 provenance verification without a `seams.verifyNpm` wrapper, while failing closed on unreadable resolvers, schema errors, unpaired `tag`/`sha` overrides (`library-package-source-invalid`, `release-npm-source-invalid`), or provenance mismatches.

## 0.303.1 — 2026-12-05

- Route direct/local forward CLI `deploy` invocations through the shared `devkit-run` node run queue (`withRunnerNodeRunPlace`, `deployNeedsNodeRunPlace`, `project-command.ts`, `runner-run-place.ts`) under `kind: 'release'` with re-entrancy (`DEVKIT_RUNNER_ADMITTED` / `heldNodeRun`), preserving `SSH_AUTH_SOCK`, `beforeDeploy`, `afterVerifiedDeploy`, unmanaged-node execution, and direct bypass for lightweight deploy subcommands/flags (`verify`, `gc`, `cancel`, `result`, `plan`, `prewarm`, `prepare`, `mirror-sync`, `--help`, `--rollback`, `--actions`, `--dispatched`, history maintenance).
- Protect PM2 7.1+ managed nodes and isolated native PM2 test fixtures from `SysMetrics` (`df`/`mount`) cgroup collisions without weakening post-stop `assertPm2PredecessorResourcesReleased`: add `packages/sdk/release/src/supervisor/pm2-sysmonit.ts` (`pm2VersionHasSysMetrics`, `readPm2SysmonitConfig` distinguishing the required `'false'` string from JavaScript's `false != 'false'` trap, atomic `writePm2SysmonitDisabled` preserving existing `module_conf.json` entries and failing closed on malformed JSON, and `pm2SysmonitRemediation`), warn in `maintenanceSupport` when PM2 `>= 7.1.0` runs with active `SysMetrics`, and disable `pm2:sysmonit` before booting isolated PM2 test daemons while keeping `assertPm2PredecessorResourcesReleased` strictly single-pass fail-closed with no command-name allowlist.
- Keep per-shard `TMPDIR` short enough for macOS's 103-byte Unix socket `sun_path` limit inside `devkit-run --shards` (`runShardedBunTest`, `resolveShardScratchBase`, `run-scratch-root.ts`): use compact `'s'` scratch prefix and `<root>/<index>` shard directories, and switch to an account-owned `0700` `<shortTemporary>/dk-<uid>` root when the caller's temporary directory (such as macOS `/private/var/folders/.../T`) would leave less than 60 bytes of socket headroom while preserving standard `<tmp>/stitchdevkit-<uid>` on short temporary roots and full `acquireRunScratch` sweep/cleanup guarantees.

## 0.303.0 — 2026-12-05

- Execute independent steps concurrently in bounded waves inside both `devkit-run --plan` (`run-step-plan/v1` optional `maxConcurrency` 1..32 and per-step `wave` 1..1000) and `devkit-verify --gate` (`.devkit/gate.json` optional `steps` with `wave` and `maxConcurrency`): share one bounded `runParallelWaves` engine (`packages/sdk/src/wave-runner.ts`) with fail-fast cancellation across sibling process groups (`group: 'own'`, `descendants: 'terminate-after-leader'`, 5 s grace), deterministic declaration-order failure reporting, line-prefixed non-interleaved output routed to stderr inside `devkit-verify --gate` so stdout stays valid JSON, single-step direct passthrough without output buffering, `DEVKIT_WAVE_CONCURRENCY` propagation into child processes, and single-scope cgroup re-entry (`buildScopeReentryArgv`) so parallel waves never split the node's memory ceiling into per-step scopes.
- Add component-scoped step reuse to `devkit-verify --gate` (`.devkit/gate.json` optional `steps[].inputs` and top-level `sharedInputs`): hash each step's declared inputs, shared inputs, `.devkit/gate.json`, unclassified tracked files, and executable file bits into a deterministic `stepDigest` (`computeGateStepDigests`), record optional `stepResults` on schema 3 `GateAttestationSchema`, skip unchanged steps in `run-progress/v1` while reusing only verified prior steps whose `inputDigest === gateDigest`, `toolIdentity`, `command`, `devkitVersion`, and `stepDigest` match, and enforce fail-closed `QualityWitness` attribution (`DEVKIT_GATE_STEP_TOKEN`) and soundness against `.passport.json` `rules.scan.roots`, `biome.json`/`biome.jsonc`, and `.devkit/plugins/**` so unchanged quality steps cannot reuse a stale witness when scanned source files change.
- Add built-in `bun test` file sharding (`--shards <N|auto>`) to `devkit-run` and `devkit run` (`packages/sdk/release/src/node/bun-test-shards.ts`, `bun-test-timings.ts`, `run-place-args.ts`, `foreign-text/bun-test.ts`): share one admitted node run place and one Linux cgroup scope across `N` native `bun test --shard=i/N` processes with per-shard isolated `TMPDIR` and an out-of-git timing cache under `$XDG_CACHE_HOME`/`$HOME/.cache` (`--timings`/`--update-timings`, canonical worktree-escape check, atomic merge), auto-size shards conservatively from cgroup memory (`cgroupMemoryLimitMb`), CPU cores, and `DEVKIT_WAVE_CONCURRENCY`, enforce fail-closed verification of every shard's summary on stderr (catching silent `--preload` throws and early `process.exit(0)`), and unify `devkit-run` / `devkit run` CLI parsing and help output in `run-place-args.ts`.
- Optimize `waitForNpmVisibility` (`stitchdevkit/release/npm`) and `clean-runner` CI / `release:smoke`: poll the three lightweight npm JSON surfaces concurrently via `Promise.allSettled`, probe `dist.tarball` eagerly without gating behind packument/attestation (failing fast on `tarball-mismatch` and retrying HTTP `404` as pending until served or timeout) while caching the verified immutable tarball URL so `.tgz` bytes are downloaded at most once across ticks, use adaptive default polling (`2s` for the first `30s`, then `5s`) when `pollIntervalMs` is omitted, and emit bounded progress lines naming pending npm surfaces to `stderr` (configurable via `onProgress` on `waitForNpmVisibility` and `NpmPublicationDependencies`, silent on immediate 1-attempt passes); parallelize `check` + `lint` in `.github/workflows/ci.yml`, independent phases of `release:smoke` / `packaged-consumer-smoke`, and `test:workspaces` via `devkit-run --shards auto`.
- Pause declared `release-memory.json` development stands before refusing local `deploy` source gates or producer builds for `headroom-insufficient` (`packages/sdk/release/src/build/local-memory-pause.ts`, `local-build-memory.ts`, `direct-gate-evidence.ts`, `producer-artifact.ts`, `stand-pause.ts`): when a local build/gate command outside a node run place needs more memory than currently available, pause declared `pausePm2` stands incrementally via `pauseStandsForRun` (preserving prior paused stands in `<pid>.json` across incremental waves), re-measure before deciding admission, and restore every paused stand in `finally` (or immediately when pausing cannot satisfy the requirement).
- Eliminate redundant multi-gigabyte disk scans and reduce peak memory during background release GC (`packages/sdk/release/src/engine/gc.ts`, `inventory-releases.ts`, `release-retention-inventory.ts`): resume intents with pinned durable plans before fresh passes, deduplicate fresh intents sharing the same `abandonedSha` within one `runPendingReleaseGc` invocation so repeated completions, deferrals or identical refusals (such as an unknown non-empty directory in a retired worktree) settle from the single pass without re-hashing every retired generation, stop immediately on `ReleaseGcYieldError`, measure release roots sequentially one hardlink map at a time instead of via `Promise.all`, and bound file-hashing concurrency adaptively by host RAM (`releaseInventoryContentConcurrency`: `4` on hosts `<= 6 GiB`, `8` otherwise).
- Retry transient unknown scope members during pre-stop `capturePm2PredecessorResources` (`packages/sdk/release/src/adapters/pm2-predecessor-resources.ts`) within the existing bounded `CAPTURE_ATTEMPTS` loop against the unchanged frozen `foreign` baseline so short-lived foreign helpers (such as PM2 7.1+ daemon `SysMetrics` `df`/`mount` probes) no longer abort initial predecessor capture, while persistent unknown births still fail with `pm2-predecessor-resources-cgroup-unknown-member` and post-stop `assertPm2PredecessorResourcesReleased` remains single-pass fail-closed.
- Add hosted CI signed npm release verification (`devkit-verify --signed-release [--release-key <public-key.pem>] [--repo <owner/name>] [--github-api-base <url>] [consumer-root]`, `packages/sdk/src/signed-npm-release.ts` and `consumer-verify-args.ts`): authenticate an npm consumer's exact pins, every `bun.lock` installation boundary (including standalone boundaries such as `scripts/release/bun.lock`), and installed `node_modules/stitchdevkit` against the Ed25519-signed GitHub Release (`SHA256SUMS`, `SHA256SUMS.sig`, and `stitchdevkit-<version>.tgz` SHA-256 → SHA-512 SRI integrity) using an external public key from `--release-key` or `STITCHDEVKIT_RELEASE_PUBLIC_KEY` (refusing missing/invalid keys, legacy `.devkit/dependencies.json`, wrong keys, tampered signatures/archives, or tampered lockfile integrity, and sending `GH_TOKEN`/`GITHUB_TOKEN` only to the initial API origin); update `packages/sdk/README.md` (`Hosted checks`) and `docs/architecture/consumer-adoption.md` to make this the canonical npm hosted CI path.

## 0.302.0 — 2026-12-05

- Retry early post-dispatch `HTTP 404` (`Not Found`) responses inside `watchWorkflowRun` (`stitchdevkit/release/library`) before the first valid `200 OK` run record is observed, sharing the bounded `attempts` and linear `backoffMs` budget for GitHub REST eventual consistency while failing closed immediately on `HTTP 404` once the run has been seen and reporting `run <id> not found ... after <attempts> attempt(s)` when `HTTP 404` exhausts attempts without observing the run.
- Export the macOS desktop offline-start primitives and one-call runner from `stitchdevkit/release` (`OFFLINE_SANDBOX_PROFILE`, `offlineSandboxArgv`, `assertOfflineProfileHolds`, `smokeDesktopApplication`, plus `DesktopReleaseHost`, `DesktopStep`, `DesktopStepResult` and `DesktopStepRunner`) and add `desktop smoke --app <path.app>` to `runDesktopReleaseCommand`, letting projects run their declared offline smoke or custom commands over any built or unpacked `.app` bundle outside `prepareDesktopUpdate` using the same sandbox profile and dual-control `assertOfflineProfileHolds` check without writing a receipt, with optional `cwd` (on `DesktopSmokeCommand` and `smokeDesktopApplication`) and `executable` override for variant bundles, managed temporary scratch cleanup, and fail-closed `desktop-release-smoke-home-occupied` checks when a caller-owned scratch directory already contains `smoke-home`.
- Harden `stitchdevkit/release/desktop-dev` with four supervisor fixes: open the native log FIFO strictly write-only non-blocking (`openLogFifoWriter`, `probeLogFifoReader`) refusing orphaned FIFOs with `DEV_LOG_FIFO_NO_READER` before stopping the running app or invoking `open -g` (so restarts do not steal focus and the runner never keeps the FIFO readable after owner exit); diagnose non-online owner failures (`diagnoseOwnerFailure`, `ManagerStatus.errLogPath` from PM2 `pm_err_log_path`, `DesktopDevStatus.ownerFailure` / `failing:` line in `formatDesktopDevStatus`, plus `owner pid <pid> starting` as the first owner log line and `owner failed:` on startup errors); write runner shutdown decisions (`shutdown requested`, gate outcome, `SIGTERM`/`SIGKILL`, `kept`) durably to the owner FIFO while surviving `EPIPE` on closed parent pipes, and settle own-repository surviving bundle apps before starting a new group (`settleSurvivingBundleApps`, recording `DEV_APP_OUTLIVED_GROUP` with a `ps` snapshot and closing survivors through the restart gate); and export `createViteMissedEventsPlugin` / `describeFsEventDropFlags` (`FSEVENT_FLAG_MUST_SCAN_SUBDIRS`, `FSEVENT_FLAG_USER_DROPPED`, `FSEVENT_FLAG_KERNEL_DROPPED`) to reconcile modified transformed Vite modules on macOS FSEvents drop flags without polling or timers.
- Batch process-group `cwd` lookups and drain buffered native FIFO lines on fast `desktop-dev` owner exits: replace per-PID `lsof` loops in `retireDesktopDevGroup` (`process-group.ts`) with one asynchronous batched `lsof -a -p <pids> -d cwd -Fpfn` query (`parseLsofCwdByPid`, reading only `fcwd` records and parsing stdout even when `lsof` exits `1` for concurrently exited members, plus optional `ProcessGroupPorts.cwdsOf`), add `LogFifoHandle.drainAndStop({ quietMs, maxMs })` (`DrainLogFifoOptions`, single-owner `autoClose: true` with wake-before-destroy so buffered lines flush without double-closing the FIFO descriptor or pinning process exit), and await `drainAndStop()` during `startDesktopDevOwner` shutdown before closing framers and `DevLogWriter`.

## 0.301.0 — 2026-12-04

- Remove the legacy public CLI entrypoints `runDeployCli` and `runReleaseEngineCli` from `stitchdevkit/release` and `runEpochCli`, `EpochCliInput` and `EpochTransport` from `stitchdevkit/release/epochs`: projects run deploy, engine and epoch commands through `runReleaseProjectCommand` (or `devkit-release`), which now also accepts optional `deployObserver` (`{ terminal }`) on `ReleaseProjectDeclaration` beside `afterVerifiedDeploy` to receive terminal deploy results.
- Keep waiting when npm has accepted a published version whose tarball is not yet served and when a workflow-published GitHub Release is still activating: raise `DEFAULT_NPM_VISIBILITY_TIMEOUT_MS` (`stitchdevkit/release/npm`) from 6 minutes to 20 minutes, continue polling accepted registry archives inside `npmStage` (`stitchdevkit/release/library`, up to 30 minutes) if the workflow exits after npm already accepted every declared package version (except when a workflow-published GitHub Release under `order: 'npm-first'` or `draft-first` with `openedBy: 'workflow'` is still missing or draft, in which case the workflow failure is rethrown), include acceptance/elapsed/retry details in `visibility-timeout` refusals, and on `npmStage` reruns where npm already holds all packages for a workflow-published GitHub Release check `releaseOnGithub` fail-closed — returning immediately only when the release is already public (`draft: false`), otherwise waiting for `trigger.workflow` without re-dispatching and re-checking `releaseOnGithub` (refusing with `release-draft-missing` or `release-still-draft` if still not public).
- Strip session D-Bus environment variables (`DBUS_SESSION_BUS_ADDRESS`, `DBUS_SESSION_BUS_PID`, `DBUS_SESSION_BUS_WINDOWID`, `DBUS_STARTER_ADDRESS`, `DBUS_STARTER_BUS_TYPE`) from child processes launched inside a cgroup scope by `devkit-run`, `withNodeRunPlace`, `runInNodePlace`, `runStepPlanInNodePlace` and `admitScriptRun` (`runPlaceEnvironment`), preventing D-Bus-migrating processes such as headless Chromium from escaping the admitted workload slice into `user.slice`.
- Fix the occupied predecessor port replacement control (`pm2-predecessor-replacement-listener-control.ts`) so an early activation refusal aborts the port-occupation waiter immediately and surfaces the activation cause on the first error line instead of hanging 45 s and discarding the cause; raise the predecessor replacement fixture's PM2 `stopTimeoutMs` and default probe deadline from 1–2 s to 15 s and count the occupation wait strictly from when `after-stop` is reached so heavy installed-lane load does not trigger premature `SIGKILL` or pre-probe timeouts.
- Automatically carry forward release notes from a calendar version that failed before serving (`preflight`, `migrate`, or pre-activation failure) on the next `deploy` / `deploy prepare` retry without manual `CHANGELOG.md` edits: when the target deployment does not contain the superseded tag (`lacks` or `none`), naming performs one bounded read-only inspection over local disk or a compact remote SSH projection of `product-release-registry.json` (all declared targets vs `unverifiedTargets`), `state/runtime/receipts/<sha>.json`, `state/runtime/control/active.json` and `state/runtime/attempts/<sha>-*.json` (`product-superseded-state.ts`, `product-superseded-projection.ts`), carrying the section back through CommonMark fence-aware (`scanMarkdownFences`), CRLF-safe, component-merging `returnVersionNotesToUnreleased` only when the deployment proves `failed-unserved` (refusing fail-closed on rolled-back `verified` versions, running attempts, `abandoned` attempts, `manual-required`/`unavailable` recoveries, `attempted`/`published`/`unknown` runtime publication, missing attempts, `actions` mode, unclosed code fences, synthetic `Publish selected components:` stubs and duplicate `release-tasks` blocks). Record optional `carriedNotesFrom` on `PreparedProductReleaseSchema` and the `release.named` progress event (`renderReleaseProgress`), accept optional `executables?: { ssh?: string }` on `prepareDeploymentCandidate`, and return `notes: 'superseded'` with a `⚠` warning from offline `assertProductReleaseTreeReady` / `release:check` when the superseded section is carriable so `devkit-verify --gate .` on a post-failure fix commit passes without manual changelog edits.
- Report scheduled self-update times for lagging nodes and tolerate host load during node updates: expose optional `nextRunAt` on `NodeUpdateSchedulerSchema` (`devkit status --json` and `renderNodeUpdateStatus`, computed from the next 15-minute calendar slot on launchd or `systemctl list-timers --output=json` with `NextElapseUSecRealtime --timestamp=utc` fallback on systemd) and add `describeNodeReleaseRollout` (used by `scripts/status-surface.ts`, whose `readSurfaces` probes `devkit status --json`) so a node with an active timer and configured source reports `will update itself at <time>` instead of claiming it cannot be updated; scale short installer step timeouts (`reader-catalog-check.ts`, `node/update/launchd.ts`, `macos-bundle/{codesign,bundle,launcher}.ts`, `resident-reader.ts`) under host saturation via `node/update/load-budget.ts`, retry transient candidate-install timeouts under load within the same 15-minute timer window via `applyCandidateWithLoadRetry` (`node/update/load-retry.ts`), and record host load (`host-load: ... reason=node-load|normal`) in `node-update-failures/` and recovery details.
- Harden the `artifact-channel` release primitive (`stitchdevkit/release`): validate `trust` via `CliTrustRootSchema` from `stitchkit/cli` (rejecting empty, whitespace-padded, prototype-polluting, or non-Ed25519 keys) and reject contradictory `requireSignature: false` + `trust` at declaration and verification time, require strictly `verifyCliManifest === 'valid'` instead of `cliSignatureAccepted`, and enforce `requireSignature` / `trust` across `runArtifactPublicationGate` and `publishDeployedArtifact` pre- and post-publish readbacks (in addition to `after.commit === sha`); validate manifest schema, identity, signature and `http:`/`https:` asset URLs before issuing any asset fetches in `verifyArtifactDelivery` and cap manifest HTTP body reads at `256 KiB`; verify `repositoryRoot` is the Git worktree root, scrub parent `GIT_DIR`/`GIT_WORK_TREE`/`GIT_INDEX_FILE`, pass `--no-ext-diff` and `^{commit}`, and refuse `:`, `.`/`..`, trailing `/`, `{`/`}`/`!` pathspecs in `changedPathsSince` / `componentShippingPaths` / `runArtifactPublicationGate`; validate `publication.cwd` containment and reject duplicate `channel.id`; replace `unpublished503BodyIncludes` with `unpublishedState` accepting the `'stitchkit-cli-distribution'` preset delegated directly to `isCliDistributionUnpublishedResponse` from `stitchkit/cli/publish` (matching `503` + `x-stitchkit-cli-distribution-state: unpublished` body-free so fault `503`s and `404`s fail closed) and add optional `unpublishedState: null` override on `createArtifactDeliveryProbe`.
- Upgrade the bundled `stitchkit` dependency pin from `0.136.5` to `0.136.8` (`CliTrustRootSchema`, `CLI_DISTRIBUTION_UNPUBLISHED_RESPONSE` / `isCliDistributionUnpublishedResponse` and separated empty-channel vs fault `503` responses in `createCliDistributionRoutes`) and raise the `stitchdevkit/release` bundled StitchKit floor (`RELEASE_STITCHKIT_RANGE`) from `>=0.133.0 <1` to `>=0.136.8 <1`.
- Tighten `stitchdevkit/release/library` push-event proofs, workflow watch/retry bounds, push timeouts, post-push resume idempotency and origin verification: filter push-triggered `workflow-run` proofs (`workflowRunSettleStage`, `tagStage`) by `event: 'push'` (configurable via `WorkflowRunProof.event`) and candidate head branch, filter workflow artifact downloads (`downloadArchives`) by trigger `event` (inheriting the matching proof's event or `npm.kind`) and `conclusion: 'success'`, and enforce fail-closed client-side `event`/`conclusion` checks in `findWorkflowRun`; raise `WORKFLOW_WATCH_TIMEOUT_MS` from 60 minutes to 90 minutes, add configurable total `watchTimeoutMs` on `WorkflowRunProof` and `LibraryNpmTrigger` plus `retryWaitMs` on `WorkflowRunProof` to re-watch automatic reruns (`run_attempt > 1`) after retryable attempt 1 failures (`failure`, `timed_out`, `startup_failure`) without sleeping on non-settled watch errors, `cancelled` runs or attempt 2+ failures; verify every `git remote get-url --push --all origin` URL strictly against `declaration.forge.repository` over `https:`/`ssh:` on standard ports in `candidate` and `push` stages before issuing `git push` (`release-origin-mismatch`, redacting credentials, query strings and fragments); skip re-pushing the deleted candidate branch in `candidateStage` when every declared tag already resolves to the committed candidate on `origin`; and add configurable `pushTimeoutMs` (default 300 s, bounded by `86_400_000` ms) on `LibraryReleaseDeclaration` and `publishProductVersion` with `product-version-git-timeout` reporting and non-fatal best-effort candidate-branch cleanup.
- Strip inherited Bun inspector environment variables (`BUN_INSPECT`, `BUN_INSPECT_CONNECT_TO`, `BUN_INSPECT_NOTIFY`, `BUN_INSPECT_PRELOAD`) across automated DevKit child-process boundaries on all platforms (`runPlaceEnvironment`, `withNodeRunPlace`, `withNamedRun`, `runStepPlanInNodePlace`, `devkit-run`, `devkit-verify --gate` / `verifySelf`, `commandEnvironment`, `ambientEnvironmentWithoutInspector`, `runDesktopStep`, `guardPayloadSpec`, `runNodeWorkload`, `runManagedFrozenInstall`, `withRunnerNodeRunPlace`, `checkoutCommands`, `createNodeJobRunner`, `shellCommandRunner`, `startConsumerUpdateChild`, `handOffApplyToOwningCommand`, `update-cli`, `npm-update`, `probes/chromium`, `checkReaderCatalog`, `ensureGenerationBinary`, `commandPublicationJournal`, `resolveKitWireService`, `runGuardedLauncher`, `wakeDevStand`, `startPidfileRole`, `buildPackageArtifact`, `emitLibrary`, `installedSdk`, `devkit-quality test` / `runTestCommand`, `bun run gates`, `takeGateSnapshot`, `readGateRuntime`, `publication-guard`, `install-idempotence`, `packaged-consumer-typecheck`, `packaged-consumer-smoke-host`, `packaged-command`, `scripts/release.ts`, `dev-delivery/{pack,consumer,ssh-scripts,remote-cli}`, `isolatedTestEnvironment` and `test/scratch-preload.ts`), preventing stale editor debugger sockets from triggering Bun/JSC `SIGABRT` under `--parallel --isolate` or attaching automated runs to an interactive debugger while preserving explicit caller environment overrides on APIs that accept them.
- Add `devkit-quality client-source-names` and `stitchdevkit/quality/policy` exports (`derivePrivateSourceNames`, `findPairedSourceCheckout`, `inspectClientSourceNames` with strict schemas/types) so a private workspace can scan its paired client source checkout (or an explicit list of client-relative paths) for private repository keys, `<repo>/<top>` paths and dated private document names (`YYYY-MM-DD-*.md`) while ignoring system deployment prefixes such as `/srv/<repo>`, without writing to the client tree or disclosing derived private names on clean runs.
- Forbid `identity.policy: "client-source"` in a repository's own `.passport.json` (`PassportSchema`), keeping `client-source` classification exclusively in `source.policy` of the paired private workspace passport while keeping `PassportCatalogSchema` tolerant across a one-release migration window so unmigrated client repositories do not drop out of fleet catalogs; narrow non-private `pairedRepos` disclosures to `public-source`, and accept optional explicit `policy` in `repositoryContentFromPassport` and `inspectRepositoryContent` (refusing conflicts with declared or `source`-inferred policies and binding caller-supplied `policy` into `policyDigest` when the passport omits `identity.policy`).
- Pass `head_sha` (and `branch` when declared, alongside `event`) in `findWorkflowRun` (`stitchdevkit/release/library`) so workflow-run lookups avoid scanning hundreds of historical runs, fall back once to page 1 without `head_sha` only when `conclusion` is omitted and the `head_sha` scan finds nothing (preserving newly dispatched `in_progress` runs without paginating history), and restart pagination from page 1 within a bounded retry limit whenever `total_count` grows mid-scan (e.g. concurrent runs appearing right after `git push`) while keeping fail-closed truncation refusals intact.
- Pass `--no-progress-meter --show-error --verbose` on the outside `curl` probe in `assertOfflineProfileHolds` (`desktop-offline-smoke.ts`) so macOS `curl` emits `* Immediate connect fail for 192.0.2.1: Operation not permitted` instead of collapsing the sandbox refusal to `Couldn't connect to server` (keeping the loopback probe non-verbose and retaining the strict `desktop-release-offline-profile-ineffective` refusal), and document the `sandbox-exec` setuid restriction (`/bin/ps` fails with `EPERM`; use `/usr/bin/pgrep`) on `DesktopReleaseInput.smoke` and in `docs/architecture/desktop-release.md`.
- Add `stitchdevkit/batch-land` and the `devkit-land` CLI (`prepare`, `apply`) for dependency-ordered, serialized atomic landing of prepared multi-file batches into a shared active checkout: full zero-write preflight (`realpath`, `lstatOrNull`, `resolveThroughExistingAncestor`, SHA-256 drift and symlink/collision refusal), JS/TS relative and monorepo workspace topological write ordering (`orderBatchWritePaths`, breaking `type-only` cycles before `runtime`), affected workspace dependency resolution (`resolveAffectedWorkspaces`), segment-boundary `warnPathPrefixes`, exclusive inter-process `flock` per checkout (`acquireBatchLandLock`, `0o700` state directory, `0o600` `O_NOFOLLOW` lock file never unlinked on release, holder metadata inside the locked fd, `--wait-ms`, non-locking `--check`), structured pre-write format checks (`formatCheck` / `beforeWriteChecks` → `format-refused` with zero writes), atomic staging/commit (`link`+`unlink` for `add`, `rename` for `replace`, `unlink` last for `remove`), structured post-land checks (`postLandChecks` with `passPaths` / `extensions` / `skipWhenNoMatchingPaths`) with private `0o700` backups and third-party-safe rollback (`lstatOrNull` before hashing so third-party edits/symlinks stay untouched in `rollback.skippedThirdParty`, monotonic `utimes` on restored files, no observers on rollback), and post-land monotonic `utimes` + HTTP/command observer verification with retouch recovery.
- Add `stitchdevkit/release/desktop-dev` (`defineDesktopDevStack`, `startDesktopDevOwner`, `createDesktopDevControl`, `startViteSupervisor`, `runDesktopDevBundle`, `stageBundleBuild`, `swapAppBundle`, `awaitDesktopDevRestart`, `createPm2ManagerDriver`, `createLaunchdManagerDriver`, `placeRestartSeal` / `readActiveRestartSeals` / `liftRestartSeal`, `watchLockfiles`, `DevLogWriter`, `createDevEventJournal`) extracting desktop development stack supervision into a consumer-agnostic primitive with process-group lifecycle and drain, PM2/launchd management with stale dump persistence, read-only single-instance socket inspection and safe process-group retirement, Vite silence/CPU-freeze/page-walk/stale-export self-healing supervision, macOS app-bundle staging/codesigning/atomic swapping with parent-exit guard, and build-activity/restart-seal readiness gates.
- Standardize calendar product versions on UTC with safe historical transition and strict owner-file checks: default `ProductVersionStrategySchema` (`versionStrategy: { kind: 'calendar' }`) and `planCalendarVersion` to `DEFAULT_CALENDAR_VERSION_TIME_ZONE = 'UTC'` (documented in `docs/architecture/product-release.md`); add the blocking `non-utc-release-version-zone` semantic rule (`devkit-quality check`, also inspecting `scripts/release/` outside `rules.scan.roots`) to reject regional `versionStrategy` zones and secondary release/version-day timezone literals; compare historical publication units in `deployment install` (`selectInstallPublication` and `preflightEngineProductRelease` via `assertInstallPublicationUnitCompatible`) by version scheme (`productVersionStrategyKey`) instead of raw `versionStrategy.timeZone` while naming differing fields in `deployment-install-publication-unit-mismatch: <fields>` and keeping every byte/digest/port check fail-closed; export strict `readOwnerFile`, `OwnerFileError`, `OwnerFileErrorCode` and `ResolvedOwnerFile` from `stitchdevkit/quality/backlog` (no system-timezone fallback, refusing missing/unreadable/invalid owner files with exact path and cause); and add the `owner-file` check (and non-blocking `status: 'warning'` / `⚠` formatting) to `devkit-doctor`, failing blockingly on invalid or unreadable `owner.json` and warning when the file is absent or diverges from `/etc/localtime` on macOS.
- Keep queued `devkit-run` processes waiting across `run-admissions.lock` contention, separate «command not started» exit codes from failing commands, and move process liveness probing out of the admission lock: treat `NodeStateLockTimeoutError` on `run-admissions` as `run-admission-lock-busy` inside `standInNodeLine` (`askForNodeRunPlace`, `runNodeWorkload`, and `enter` retry within `--wait`, bounding each lock attempt to the remaining wait and raising `leaveRunQueue`/`releaseRun` teardown lock waits to 30 s); make `devkit-run` (`runNodePlaceCli`) emit a single `command not started: <reason>` line to stderr without a stack trace and exit `75` (`RUN_REFUSED_EXIT`) for admission refusals and any pre-start lock/registry/policy failure (preserving the command's own exit code once started, `64` for CLI usage, and `130` for queue `SIGINT`); trust active `O_CLOEXEC` holder leases (`probeRunHolderLease === 'held'`) without re-spawning process probes, add matching waiter kernel `flock` leases (`run-places/waiter-lease-<waitId>.lock`), parallelize `living` / `livingAdmissions` with `Promise.all`, and pre-probe non-leased holders and waiters outside `run-admissions.lock`.
- Replace `gh run watch --exit-status` inside `watchWorkflowRun` (`stitchdevkit/release/library`) with bounded GitHub Actions REST polling (`gh api repos/<repo>/actions/runs/<runId>`, or `repos/{owner}/{repo}/actions/runs/<runId>` when `repository` is omitted), eliminating `host-command-output-budget-exceeded` failures caused by cumulative status-table redraws on long multi-job runs: each poll runs under `STAGE_QUERY_TIMEOUT_MS` and `STAGE_OUTPUT_MAX_BYTES`, parses via `WorkflowRunRecordSchema` with strict run-ID verification, enforces the total `timeoutMs ?? WORKFLOW_WATCH_TIMEOUT_MS` budget (accepting optional `pollMs` and `now` and forwarding `now`/`sleep` from `proofs.ts` and `npm-stage.ts`), retries only consecutive transient HTTP or single-poll timeout errors (resetting on each valid poll), and fails immediately with `WorkflowWatchError` on terminal non-`success` conclusions.

## 0.300.0 — 2026-12-03

- Give a project on PostgreSQL with Prisma migrations the database half of its maintenance window from DevKit: `createPostgresMaintenance` (`stitchdevkit/release/adapters`) supplies `backup` (a custom-format `pg_dump` named by the release SHA, private from its first byte, published by a record and idempotent per SHA and database), `verifyBackup` (the evidence, the database identity and the bytes authenticated, then `pg_restore --list` read whole and non-empty, with optional `requiredTableData`), `verifyRecovery` (the ledger holds each sealed migration once with the release tree's bytes, and the live schema equals the backup restored into a scratch database with the migration files applied; a project with its own backup format names its plain dump through `retainedDump`) and `assertPreconditions`/`readPreconditions`, which run the project's refusal predicates of still-pending migrations in one read-only snapshot before the first SQL; every refusal has its own `postgres-*` code, and the maintenance surface and process supervisor stay the project's.
- Say before the first stage of `bun run release` what this node holds against `devkit update`, read from `devkit status --json`: a working-tree build of the released version (`node-dev-build-superseded`), a build of another version (`node-dev-build-held`, with `bun run dev:restore --local --confirm`) or a manual hold (`node-updates-held`); `node-update` restores the signed release over a build of this very version whose hold `dev:deliver` placed and then updates, and stops on anything else without replacing it. A release used to meet the hold only in `node-update`, after GitHub and npm had published.
- Print a refusal of `bun run dev:deliver`, `dev:restore` and `dev:status` as its own line (`dev-delivery-outer-node-refused: …`, `Unknown option: …`) with exit 1, instead of an uncaught error under a source frame and a stack; anything that is not a refusal keeps its stack.

## 0.299.0 — 2026-12-03

- Follow a declared build directory that is a link into the directory it reaches (`resolveBuildDirectory`), so a native build kept outside its checkout — a Rust `target` linked to `~/.cache/<project>-target.noindex` — is measured and trimmed under its quota; the directory must be inside the project or strictly below a user cache root (`$XDG_CACHE_HOME` or `~/.cache`, `~/Library/Caches`), and any other target is reported as `build-directory-outside-allowed-roots` with nothing there measured or removed.
- Wait for a workflow run as long as the run may last: `watchWorkflowRun` takes `WORKFLOW_WATCH_TIMEOUT_MS` (one hour) or its own `timeoutMs` instead of the limit of a query, which cut the watch of a two-minute run at 61 s (`command-timeout-exceeded`) in the `evidence` and `npm` stages of `bun run release`.
- Find the clean-runner run of a release candidate while it is still going: the `ci` and `evidence` stages of `bun run release` list the workflow's runs via REST and choose the candidate's by `head_sha`, because GitHub's commit filter (`gh run list --commit`) leaves out a run in progress and the release was refused with `release-ci-evidence-missing` while the run was visibly running; `evidence` also asks again for up to 60 s while a run just dispatched is not yet listed.
- Read the lock file, the lock wait and the runtime root in one load of the release runner (`release-runner.js launcher-settings`) instead of three on every release on its node, and observe a launcher with a wait that starts at 100 ms and doubles up to the poll interval instead of a fixed second; a loopback release of the test suite went from 4.4 s to 2.9 s of transport, and the bounds of observation are unchanged.
- Read an observation of a release that does not parse — the node's evidence caught mid-write — as unavailable for now within the same 30 s as a node that could not answer, instead of refusing a release whose engine had already verified; an oversized answer is still refused at once.
- Stop `admitScriptRun` from running its script again without end on a node with no run policy and inside a queue-only place: the script it runs again carries `DEVKIT_SCRIPT_RUN=1` (`SCRIPT_RUN_ENVIRONMENT`) and goes on `inside`, and a live queue-only place above the process (`DEVKIT_NODE_RUN_QUEUE`, checked against the queue's registry) counts as held, where only a scope did before — one machine ran 294 copies of one gate in three and a half minutes.
- Wait for a run place to the end of `--wait <seconds>`: the line refused one poll (5 s) before its deadline, so a wait of 5 s or less was refused at the first ask (`Waited 0 s of 5 s for the place.`) and every longer wait lost its last part; the last pause is now shortened to the time left and the refusal comes when the time is up.
- Give a consumer's fixture a way to drive the engine's own commands through the runner: `release-run <engine command> …` in `runReleaseProjectCommand` runs the command as a release run executes it on its node (`release-run rehearse`, `release-run deploy --sha … --candidate-digest …`, `release-run verify`), where `deploy` stays the operator's release of HEAD; a fixture no longer needs `runReleaseEngineCli` for it.
- Answer a gate that is reused without waiting for the node's run place: `devkit-verify --gate` outside a place decides first whether the recorded run still stands for the tree (`gateReuseDecision`, the one decision `verifySelf` and `inspectConsumerGateProof` also use) and prints `"gates": "reused"` at once, where it used to stand in the line first and decide inside — 157 s of waiting for 11 s of work in one measured project; a gate that has to run prints `devkit-verify: the gate runs: <reason>`, waits for the place and decides once more under the gate lock, so it reads the tree, the attestation and the runtime probe twice. A gate run from its own declared gate, or against a release that is not accepted, is refused before the line rather than after the wait.
- Release a project that keeps nothing in `scripts/release` but its declaration: the new `devkit-release <command>` bin finds `scripts/release/project-config.ts` or `scripts/release/declaration.ts`, generates the runner (one `runReleaseProjectCommand` call) at the canonical path `scripts/release/runner.ts` in memory, and builds, checks, gates and deploys it as a runner file; the commit comparison before a deploy judges the declaration and what it imports, a hosted gate attests the generated runner's bytes, and `check`/`gate` run again inside the node's place through `devkit-release`, not through a runner path that is not on disk.
- Refuse `devkit-release` before any command when the project keeps its own `scripts/release/runner.ts` (`release-runner-file-present`), when the declaration exports `releaseDeployConfig` (`release-runner-deploy-config-exported`), or when the `stitchdevkit` the declaration imports is another installation than the bin's or not the version the project pins (`release-runner-devkit-mismatch`, through `verifyInstalledRelease`).
- Refuse a deploy of the runner generated from the declaration while its commit still holds `scripts/release/runner.ts`, deleted only in the working tree (`release-runner-file-committed`): a clean checkout of that commit releases through the file, so the deploy would ship a runner no commit names.
- Refuse a release build whose runner takes `stitchdevkit` from an installation inside the project whose `bun.lock` `candidate.identityFiles` does not name (`release-runner-lock-unbound`, naming the lock to add), for a runner file and a generated runner alike: two releases built by different DevKits no longer read as one candidate. The lock is the nearest `bun.lock` from that installation up to the project root, so a Bun workspace member without a lock of its own is bound by the workspace's.
- Read the declaration-alone layout in `devkit-doctor`: `release:check` = `devkit-release check` with a declaration and without a runner file or release package is `adopted`, and a project that installs DevKit once, at its root, has its layout read from `scripts/release` (`layout: passed`, or the missing declaration or the runner file left beside it as `layout-release-engine-partial`) only when its `release:check` is `devkit-release check`, so a single-boundary project with its own runner or its own `release:check` gets no new finding; `stitchkit-installations` walks from the declaration, and the run-queue audit counts `devkit-release check|gate` as self-admitting.
- Print the epoch scripts of `epoch init` through the project's runner (`bun scripts/release/runner.ts epoch <cmd>`, or `devkit-release epoch <cmd>`) and stop laying down `scripts/release/epoch.ts`.
- Build an in-memory runner entry despite a plugin that matches every specifier: Bun 1.4.5 ignores `files` for an entrypoint some `onResolve` matches (StitchKit's native packaging uses `/./`), so `bundleRuntimeProgram` resolves its in-memory sources first.
- `stitchdevkit/release/library`: a library publication primitive. A `LibraryReleaseDeclaration` names the tags of a run (each with one or more npm packages at their own versions), a non-empty list of proofs (`node-receipt`, `workflow-run`), the signer (`node-key`, `workflow-secret`, `none`), where assets are built, the npm trigger (`dispatch`, `tag-push`), the GitHub Release order (`draft-first`, `npm-first`), `latest` per tag, the candidate branch prefix and the stages after the release; `libraryReleaseStages` derives the order, `runLibraryStage` runs one stage per process, `runLibraryRelease` runs them through `conductPublication` under one journal record per run, and `downloadReleaseAssets` gives a library's own stage the assets of its tag's GitHub Release.
- DevKit's own release now runs on that primitive (`scripts/release/devkit.ts`) with the same thirteen stages and `status`, in the same order, the same refusal codes and journal identity.
- `findWorkflowRun` finds the run of a workflow for an exact commit (and, for a run a pushed tag started, that tag as its head branch); exported from `stitchdevkit/release/library` with `watchWorkflowRun`, `parseWorkflowRunId`, `publishProductVersion` and `changelogSectionOf`, which were reachable before only by deep imports.
- `publishProductVersion` takes a list of tags and pushes the branch and every tag in one atomic push, refusing a tag that no longer names the commit (`product-version-tag-moved`).
- Refuse a library declaration before any proof when two tags would carry one name (`library-tag-repeated`), more than one tag would become the repository's latest release (`library-latest-repeated`), a package name is not one npm accepts (`library-package-name-invalid`), or assets the node builds are to be created public after npm (`library-order-unsupported`); a workflow artifact is taken from the run of the tag when the npm workflow built it and from the run of the candidate branch otherwise, chosen by head branch as well as commit.
- Enter every host over ssh with DevKit's own options, whatever the machine's `~/.ssh/config` says: each `ssh`, `scp` and `rsync --rsh` a release, an epoch command, a node update or `dev:deliver --ssh` starts takes them from one builder (`transports/target-ssh.ts`), which refuses agent, X11, Kerberos-credential, port and tun forwarding (`ForwardAgent=no`, `ForwardX11=no`, `ClearAllForwardings=yes`, `GSSAPIDelegateCredentials=no`, `Tunnel=no`) and multiplexes only on DevKit's own masters (`ControlMaster=auto`, `ControlPersist=120`, `ControlPath` under `/tmp/stitchdevkit-<uid>/ssh`, mode 0700), because a master an operator opened with agent forwarding hands the agent to every client that joins it, even one that says `ForwardAgent=no`. A release declaration may set `sshAgent: 'none'` beside `sshHost`: no agent then authenticates DevKit to the target (`IdentityAgent=none`), and the machine's `Host` entry names the key with `IdentityFile` and `IdentitiesOnly yes`; a `ProxyJump`/`ProxyCommand` hop is entered with its own `Host` options. rsync's remote shell is now quoted the way rsync reads it, so an ssh path with a `'` in it is carried whole.
- Compare two real preparations in the public assembly's determinism check: `prepareLibraryPackage`, `stagePublicNpmPackage` and `assemblePublicRelease` take `libraryCacheRoot` (null prepares and compiles the library whatever `DEVKIT_LIBRARY_BUILD_CACHE` names), and both assemblies the check compares pass it; inside a gate the second assembly used to be a copy of the first from the run's emit cache, so the check could not see a nondeterministic byte.
- Pack the same tree to the same bytes from any directory: the private terminal core is bundled without whitespace and comments, because the bundler headed each inlined module with its path relative to the directory the packer ran in, and one tree packed from two checkouts gave two archives.
- Prepare one library once per run: inside a run that names `DEVKIT_LIBRARY_BUILD_CACHE` (formerly `DEVKIT_LIBRARY_EMIT_CACHE`, which held only compilations), the first preparation of a tree keeps the whole staged package under a key of its sources, manifest (with the version), compiler inputs, the packer's own source, Bun, platform and architecture, together with the digest of every installed file it bundles; every other preparation of the same key checks those files and copies it back, and is refused (`library-prepared-installed-changed`) when one changed (measured: 10 of 15 preparations in the packing tests, 5.2–5.8 s each before, 0.15–0.3 s after); the archive is still packed every time, and an ordinary pack prepares for real.
- Prepare every released archive for real whatever its environment holds: `bun scripts/publication-guard.ts --assemble` and `--stage-npm`, `scripts/pack-release.ts`, `bun run origin:publish`, the release smoke and `dev:deliver` pass `libraryCacheRoot: null` (`buildPackageArtifact` and `packRelease` take it too), so a kept library build of a test run can never stand in for the preparation of what is signed, published or delivered.
- Hand a shared build over safely between processes: a hold appears with its holder already in it, is released and cleared by moving it aside first, and a build whose name another process published while it built yields to what was published (`publishByRename`) instead of failing; the test fixtures that share one build per run (`publishOnce`, the compiled host binaries) use the same protocol.
- Stage the library, digest it and restore its kept compilation in batches: staging went from 0.7–1.2 s to 0.08 s and restoring a kept compilation from 2.0–3.0 s to 0.15–0.25 s per pack.
- Know an inner node from an outer one by the machine's shared zone mark `/etc/stitch/zone`, one word, `inner` or `outer` (`readNodeZone`, read as a regular file, never through a link): `dev:deliver` delivers a working-tree build only to an inner node and refuses an outer one (`dev-delivery-outer-node-refused`, formerly `dev-delivery-client-node-refused`), and DevKit's own marker `/etc/stitchdevkit/client-node` (or `<stateRoot>/client-node`) is no longer read. A machine without a zone, or with a mark that is not exactly one of the two words, is refused (`node-zone-missing`, `node-zone-invalid`, `node-zone-unreadable`), never taken for an inner one.
- Call no other node through the wire from an outer node: `devkit consumer-update` whose issuer is another node is refused there before a launch or a call (`consumer-update-outer-node-refused`), and an issuer on an outer node refuses to read a caller on another node (`consumer-update-issuer-outer-node-refused`); asking the machine's own node reads no zone and stays, and the node still answers the inner nodes and publishes its release lifecycle to its own topic.
- Preserve consumer file modes (`0600`, `0400`) and untouched files across `applyLockedConsumerUpdate` publish and rollback (`writeFileExactMode`, explicit mutated-file and created-directory tracking, collected rollback errors with `{ cause }`), publish regular files atomically in `publishByRename` via hard `link` + `rm` so concurrent builders never overwrite the winner, reject leading-zero release versions (`01.2.3`) in `ReleaseVersionSchema`, and parse top-level shell chains and pre-`--` wrapper flags per step in `devkit-doctor --run-queue`.
- Bind `epoch context` and `epoch status` to `window.baseline` (refusing or withholding foreign metrics on mismatch or mid-flight rotation, and refusing mid-scan rotation on the node with `epoch-baseline-conflict`), reject impossible Gregorian calendar dates and invalid times/offsets in epoch journals, nginx access/error logs and app logs (`calendar-date.ts`), scope PM2 combined-log rotation exclusion in `windowSources` to `pm2-rotation` files of the same origin and directory, and unify CommonMark CRLF-safe `proseMask` across task bodies, vocabulary detection, epoch journals and backlog reference scanning.
- Pin library publication stages (`candidate`, `workflow-start`, `workflow-settle`, `commit`, `tag`, `push`) to the journal's candidate SHA via `--candidate <sha>` (refusing drift with `release-candidate-moved` before pushing or tagging), pass `--repo` to `watchWorkflowRun` across proof and npm stages and read the exact watched run ID via `/actions/runs/{run_id}`, and paginate `releaseOnGithub` and `findWorkflowRun` past page 1 while distinguishing complete-scan absence from truncated or failing API responses.
- Align `readHostAppsOwnership` with `deployment-reservations.json` `quarantineMs` through one shared `activePortQuarantines` helper, deduplicate ancestor path canonicalization onto `packages/sdk/src/path-ancestor.ts` (`resolveThroughExistingAncestor`), and deduplicate `assertExactKeys` onto `process-activation.ts`.
- Harden `devkit-quality requirements-index` (pre-write canonical path collision checks via `path-ancestor.ts`, directory refusal, exact-mode staged writes and `--index` rollback on `--pages` failure), enforce `stage.forbidden` on declared `removed`, `moved[].from` and `moved[].to` in `stage-scope`, and detect duplicate/conflicting wave rows in `parseWaveTable`/`inspectWaveTable` plus cross-date `shortTaskName` collisions in `computeWaves`.
- Guard `contrib/install.sh --uninstall` with DevKit ownership checks before any deletion, verify the installed CLI entrypoint (and `--version` when Bun/deps are active) before taking the installer fast path and before swapping staged packages, fall back to a full gate in `scripts/gate-selection.ts` whenever a changed non-document file is not reached by any test (resolving quoted `.ts`/`.tsx` path references rather than bare basenames), repair broken documented subpaths and non-bin CLI references across active docs with an automated contract test, and synchronize `README.md` surface counts (`33`/`8`/`37`) through `scripts/gen-llms.ts`.
- Record who paused each PM2 stand, why and how the pause ended: `pauseStandsForRun` writes a `0.298.x`-compatible `release-memory-pause-context/v1` sidecar (`context/<pid>.json`) carrying `admissionId`, `label`, `project`, `kind` and per-stand `reasons`, skips already-online stands on return instead of restarting them (`started-externally`), and records bounded pause history (`history.jsonl`, 7-day / 1,024-entry retention, including `interrupted: true` on `SIGKILL`/crash recovery); `readNodeMemoryPauses()` (`stitchdevkit/release/run-observation`) exposes active/orphaned attribution, run-history `expectedReturnAt` / `expectedDurationMs`, recent `history` and `configuredStands`, and `devkit stand-pauses [stand]` plus the read-only `node-stand-pauses-read` node command answer without root or over remote read lanes.
- Add `apps observation-retired-source-preview` and `apps observation-retired-source-recover` (`previewRetiredSourceObservationRecovery` / `executeRetiredSourceObservationRecovery`) to verify and recover `source-identity-mismatch` controls produced when an active deployment inherits the observation journal prefix of a completed `deployment-retire` predecessor without an `identity-cutover` receipt, preserving original cursors and sequences with zero `IndexStateSchema` changes, pre-validating and atomically writing `source-evidence` artifacts before replacing `index.json` as the atomic commit point in both cutover and retired-source recovery.
- Let runs declare a narrower memory budget with `devkit-run --memory-mb <mib>` (and `memoryMb` on `runInNodePlace`, `withNodeRunPlace`, `takeNodeRunPlace`, `runStepPlanInNodePlace`, and `admitScriptRun`, bounded by the node envelope ceiling) so short quality runs that already fit in live available memory never pause PM2 stands (`stitchdevkit` root `check` uses `--memory-mb 4096`); pause online `pausePm2` stands incrementally in declared order inside `admitRunPlaceHeadroom` and stop pausing as soon as live headroom fits the requested memory budget; restore already-paused stands immediately on mid-pause stop failures or aborts, mark `SIGINT`/`SIGTERM`/`SIGHUP` returns as `interrupted: true` with signal detail in `history.jsonl`, record `left-down` and retain failed stands in `<pid>.json` on `pm2 start` failure, and surface orphaned/unrecovered stands in `devkit stand-pauses` and `apps doctor` (`standPauses`, degrading doctor status).
- Verify `HEAD` against every release tag commit (`refs/tags/<tag>^{commit}`) in both `runLibraryRelease` and `runLibraryStage` before every post-push stage (`assets`, `github-release`, `npm`, `verify`, `publish-release`, `after`), refusing drift with `release-candidate-moved` naming both SHAs; match non-TypeScript inputs in `scripts/gate-selection.ts` strictly by repo-relative or resolved relative path (`referencesFileByPath`) rather than bare basename substrings, falling back to a full gate when no path link is proven.
- Preserve pre-existing retired directory modes across `applyLockedConsumerUpdate` rollback via `mkdirExactMode` (`locked-transaction-fs.ts`) while removing directories created during the failed install; classify `bun run <bin>` targets outside `package.json` `scripts` through the single unified command rule (`classifyCommandTokens`) in `devkit-doctor --run-queue`; apply shared CommonMark `proseMask` across Markdown body readers in `packages/sdk/quality/src` (`backlog-file-references.ts`, `rule-links.ts`, `plan-numbers.ts`, `requirements-trace-specs.ts`) and restrict `backlog-journal-lane.ts` lookups to YAML frontmatter; enforce the shared `verify_owned_package_dir` ownership check in `contrib/install.sh` before moving an existing `$PREFIX/package` during install as well as `--uninstall`; and verify full `baseline.subject` placement identity (`projectId/deploymentId/environment`) across epoch `baseline-read`, `window`, mid-scan re-reads, remote client and journal comparisons (`epoch-baseline-identity-mismatch`).
- Add the release artifact distribution channel primitive to `stitchdevkit/release` (`defineReleaseArtifactChannel`, `readPublishedArtifact`, `artifactPublicationVerdict`, `artifactChannelAction`, `changedPathsSince`, `componentShippingPaths`, `runArtifactPublicationGate`, `assertOwnerOnlyFile`, `readOwnerOnlySecret`, `publishArtifactFromRepository`, `publishDeployedArtifact`, `artifactDeliveryProblems`, `measureArtifactAsset`, `verifyArtifactDelivery`, `createArtifactDeliveryProbe`) and the `devkit-artifact-gate` bin, backed directly by `CliBuildManifestSchema`, `compareCliVersions` and `verifyCliManifest` from `stitchkit/cli` with owner-only secret enforcement, secret redaction, isolated scratch publication, and public-phase activation/delivery verification (`docs/architecture/artifact-channel.md`). `readDeployedCommit` receives an `AbortSignal` and is cut after `deployedCommitTimeoutMs` (15 s); a `503` is an empty channel only with a declared body marker; `deliveryDeadlineMs` bounds the whole delivery probe; the probe carries `dependsOn`/`process`, and a failed publication names the channel's `manualRecovery`.
- Let a managed application declare the parts no process runs: `defineManagedApplicationRelease` takes `parts` (each with `id`, `inputs`, `outputs`, a `build` script, optional `check`/`test`, `packageRoot` and `dependencies`) and `dependencies` on the application, and derives one component per part with `<part>-build`, no process and no probe; a static bundle is no longer an output of the API process, so an interface change rebuilds the bundle alone and restarts nothing, and the application keeps no build that no component plans. A duplicate part id, a dependency on an undeclared part and an output that overlaps another component's are refused, and `adoptManagedApplicationRelease` checks every part's scripts.
- Deploy past an untracked file in a path the project declared outside every shipped byte: the release-tree check (`resolveReleaseSource`, `assertReleaseRepository`) leaves out an untracked file that matches `componentGraph.ignoredPaths` or `impact.ignoredPaths`, so a task delivered into `docs/` while a release runs no longer refuses the deploy with `Release repository is not clean` and costs a new attestation; a changed tracked file in any path and an untracked file in a shipped path still refuse.
- Upgrade the bundled `stitchkit` pin to `0.136.5`, `@stitchwire/client` to `0.33.0` (additive: the `trace` and broker-health types) and `oxc-parser` to `0.161.0`; the presets are proved on Biome `2.6.10`.
- Read the PM2 history of a node past process proofs an earlier engine archived: an attempt or a result now reads `database.maintenance` in the maintenance journal's form, with `processQuiescence` and `processQuiescenceFailure` opaque, so an attempt written with `pm2-maintenance-quiescence/v1`, or with a v2 proof whose stop evidence predates today's rules, no longer refuses the whole `pm2-temporary-process-page` of its node with a `ZodError`; every one of 413 attempt archives of one production node reads now, 11 of them refused before. A history file that does not parse is refused with its path (`temporary-pm2-history-corrupt: <file>`).
- Answer `check --help` of a project runner (`runReleaseProjectCommand`, `devkit-release`) with what the check runs, in its order, and exit 0; another option is one line of refusal with the usage and exit 2 (`check accepts no options: <options>`), not an error with a DevKit stack. The runner's own help says what `check` does instead of naming only committed source.
- Start a Mac application before its update is prepared: `defineDesktopRelease` takes a required `smoke`, the project's start of the `.app` unpacked from its update package, which `desktop prepare` runs under a `sandbox-exec` profile that denies every connection but loopback, with an empty `HOME`, after the package verifies and before the receipt; a start that fails writes nothing. The profile is proved on the machine before the build: `192.0.2.1` must be refused by the sandbox itself (`desktop-release-offline-profile-ineffective` on a timeout or an answer) and `127.0.0.1` must answer (`desktop-release-offline-profile-blocks-loopback`). The receipt is `desktop-prepared-update/v2` and records the start; `desktop publish` refuses a v1 receipt with `desktop-release-smoke-missing`.
- Keep the cause of a long test failure in the gate log: a failure the gate shortens to its first and last kilobyte now also keeps the error lines of the part it leaves out (`error:`, `…Error:`, `cause:`, up to 2 KiB), so a native qualifier's own refusal or the members of an `AggregateError` printed between the two are no longer dropped as `[truncated]`.

## 0.298.1 — 2026-12-02

- Publish the signed archive to npm: `npm-publish.yml` no longer gives `actions/setup-node` a `registry-url`, whose placeholder `NODE_AUTH_TOKEN` made trusted publication refuse the job (`oidc-context-invalid`), so 0.298.0 was tagged and assembled but never reached npm; this version carries everything listed under 0.298.0.

## 0.298.0 — 2026-12-02

- Release DevKit itself through the public path with one command, `bun run release <version> [--message <file>]` (`scripts/release.ts`, `scripts/release/`): a candidate commit made from the working tree, the node's full gate and a clean-runner workflow (`ci.yml`) proving that candidate at the same time, the release commit, annotated tag and atomic push, the signed assets as a draft GitHub Release, the same signed archive published to npm by `npm-publish.yml` on the tag's own ref, verification of both from the outside, the release made public, and the publishing node updated; every stage passes over what an earlier run did, and each transition is written to the node's publication journal.
- Publish to npm the archive whose SHA-256 the release signed (`scripts/release/npm-publish.ts` through `publishTrustedNpmPackages`) instead of an archive packed in CI, so `npm view stitchdevkit@<version> dist.integrity` is the digest of `stitchdevkit-<version>.tgz` in the GitHub Release and the provenance names `refs/tags/v<version>`.
- Retire the root-owned owner transaction and DevKit's publication into the internal origin (`bun run release:publish`, `release:owner-install`, `release:mirror`, `release:ledger`, `release:rollback`, `release:observation`, `scripts/release-transaction/`, `scripts/release-seal.ts`, `/etc/stitchdevkit/release-owner.json`, `.github/workflows/mirror.yml`, the `--gates-only` flag of `bun run release`); a machine that publishes DevKit declares `/etc/stitchdevkit/release-publisher.json` (`schema: "release-publisher/v1"`, `gateUser`, `signingKey`) and a machine without it is refused by name (`release-publisher-profile-missing`).
- Read the public channel in `bun run status`: the latest GitHub Release and npm `latest` as one `channel` line (a difference between them is `bad`), the installed `apps` surface against the published version, and paused stands from the node's run-admission records; the `release` and `readers` lines of the owner transaction are gone.
- Record a freshness receipt for a selective gate run under the mode `selective` (`recordGateFreshnessProof` takes `mode`), never replacing a whole receipt of the same tree: a patch release reads the receipt as its proof of the gate, and `devkit-quality gate-status`, which asks for a whole gate, still reads a selective receipt as stale.
- Let a caller name the machine whose origin profile is read (`profileInput` on `restoreDevkitArchive`, `runLocalReleaseCheck`, `machineHasOrigin` and `readConsumerArchiveFromOrigin`, a filesystem prefix as elsewhere), so «this machine has no origin» is answered for the machine asked about and not for a node root other runs share.
- Remove the SDK modules only the retired owner transaction used (`release/src/node/job/internal-release-job.ts`, `release/src/node/memory/headroom-admission.ts`, `pauseForRelease` and `restoreReleaseMemory` in `release/src/node/memory/stand-pause.ts`); a run returns the stands it paused through the session `pauseStandsForRun` gives it.
- Read a suite only from a signed origin in the consumer updater: `fetchSuite` requires `originRoot` and `publicKeyPem`, and `devkit-update` and `bun run consumer:fetch` refuse a machine with no usable origin profile and no `--origin` with `origin-unavailable` before anything is fetched. The GitHub path (`--github-fallback`, `--repo`, `resolveLatestSuiteTag`, the `mirror` provenance) is removed: a public GitHub Release holds the signed npm archive and never a suite manifest, so `consumer:fetch v0.297.0` without an origin downloaded every asset and then failed with `ENOENT` on `stitchdevkit-0.297.0.manifest.json`. `DEVKIT_REPOSITORY` keeps its export from `stitchdevkit`.
- Name the output tree that moved when activation refuses to prove a PM2 predecessor (`pm2-predecessor-binding-unproven: <process>; output tree changed since activation: <outputs> in <release root>; …runtimeStatePaths`), and each identity check that failed instead of the process alone; and report serving output trees written after activation in `apps doctor` (`outputsWrittenAfterActivation`: release root, output, entry count, most-written directories, by change time against `.release.json`, declared `runtimeStatePaths` left out), which makes the doctor `degraded` before the next release would stop at `activate`.
- Bind the npm install of `devkit consumer-update` to the signed release: `--version` is read from its own signed GitHub Release (`readGithubReleaseHead` takes `version`, tag `v<version>`) instead of being taken on its word, the registry's archive for the target is downloaded before anything changes and refused unless its SHA-256 is the signed one (`consumer-update-npm-archive-not-signed`) and its SHA-512 the integrity the registry declares (`consumer-update-npm-integrity-mismatch`), and a `bun.lock` that records another integrity after the install is rolled back (`consumer-update-npm-lock-integrity-mismatch`).
- Carry the work items a DevKit release resolves in its publication again: `bun run release <version> --message <file> --work-items <file>` seals the list (`ReleaseWorkItemReference`) with the message as the release intent of the publication run, so a consumer's `requires: work-item` resolves from the publication journal; a list that is missing or not of that shape refuses the release before any stage (`release-work-items-missing`, `release-work-items-invalid`).
- Require a kind for every run of `devkit-run` and `devkit run` (`run-kind-missing`, exit 64, before the run stands in any line), let it name its task (`--task <reference>`) and record who started it: `readNodeQueue()` answers `task` and `initiator: { address, proof: 'boundary' | 'environment' } | null` for each holder and waiter, from a `run-origin/v1` record beside the place.
- Take the place anew for each attempt of `devkit-run --attempts <2-5>`, so a retry does not hold the node between attempts; raise a waiter that stood 30 minutes to the highest priority in the line (`ageRunWaiters`, `RUN_WAITER_AGING_SECONDS`), so a strict `run-priorities.json` cannot starve a run.
- Refuse a heavy run on a disk fuller than the node allows (`disk-guard.json`, `node-disk-guard/v1`, `run-disk-guard-refused` with the build directories by project) and keep the build directories a project declares (`.devkit/build-directories.json`, `devkit-build-directories/v1`) under their quota by removing their oldest entries after a run.
- Add `devkit dependency-store [root] [--check]` and run it after the install of `devkit consumer-update`: it removes from `node_modules/.bun` the package versions `bun.lock` no longer names and no link reaches (`pruneDependencyStore`), because Bun's isolated linker keeps every version it ever installed (6.7 GiB of history against 2.2 GiB installed in one measured project).
- Add `admitScriptRun` to `stitchdevkit/release`: a heavy package script runs itself again inside the node's run place unless it holds one and answers `{ status: 'ran', exitCode }` or `{ status: 'inside', args }`, with `--wait <seconds>` read from its arguments and absent from `args` in either case; previously described as returning the exit code, or 75 when the node refuses — the `admitFullRunIfNeeded` products kept as a copy in `scripts/node-run.ts`; `devkit-run` shares its exit code and run time limit (`RUN_REFUSED_EXIT`, `RUN_RUNTIME_MAX_SECONDS`).
- Add `httpAvailabilityMeasurement` and `sampleHttpTargets` to `stitchdevkit/release`: a project names its public addresses (`{ id, url, status?, body? }`) and windows instead of writing the availability sampler around `fetch`; every target is sampled in parallel, uncached and without following redirects, and an unready sample names each failing target with its status, an unexpected body, or the class of the transport failure.
- Let a project act around its deploy from the one runner: the release declaration of `runReleaseProjectCommand` takes `beforeDeploy({ args, projectRoot })`, run before `deploy` starts and refusing it by throwing, and `afterVerifiedDeploy({ result, projectRoot })`, run only after a succeeded, verified deploy, whose failure makes the command exit 1; a deploy entry kept only to publish a CLI or check binaries around `runDeployCli` is no longer needed.
- Remove the public names only the retired owner transaction used, after the import scan of the consumers on both machines found none of them in code: from `stitchdevkit` `CanonicalReleaseTransactionEvent(Schema)`, `CanonicalReleaseTransactionReadOutcome(Schema)`, `RELEASE_TRANSACTION_STAGES`, `ReleaseReceipt(Schema)`, `ReleaseReceiptContent(Schema)`, `ReleaseTransactionCursor(Schema)`, `ReleaseTransactionLogReadOutcome(Schema)`, `ReleaseTransactionReceiptReadOutcome(Schema)`, `ReleaseTransactionPlannedStages(Schema)`, `ReleaseTransactionStage(Schema)`, `publishReleaseOriginVersion`, `signReleaseOriginValue`, `verifyReleaseOriginValue`, `updateReleaseOriginChannel`, `withFileFence`; from `stitchdevkit/release` `appendObservationEvent`, `assertReleaseContentIdentity`, `assertReleaseContentNotes`, `readDeclaredReleaseContent`, `describePublicationRun`, `projectPublicationEventsFromTransaction`, `publicationFailureDetail`, `recordNodePublication`, `measureReleaseHeadroom`, `releaseHeadroomRefusal`, `releaseHeadroomRequirement`, `nodeRunEnvelope`, `readNodeRunPolicy`, `stopRunScopeAfter`. The reader of owner transaction records on a node goes with them (`release-transaction-observation-contract.ts`, `abandoned-release-transactions.ts`): `node-abandoned-runs` no longer reports `releaseTransactions` or `releaseTransactionsNotExamined`, since no node holds an owner profile.
- See and refuse heavy work outside the node's run queue: a node declares `outside-queue.json` (`node-outside-queue/v1`: `cpuPercent`, `windowSeconds`, optional `memoryMb` and `exemptCgroups`) beside `run-envelope.json`; `measureOutsideQueue` names every cgroup outside the run scopes at or above it over the window with its busiest processes; `bun run status` shows it as the line `outside the queue`, `apps doctor --json` as `outsideQueue` (and `degraded`), and `devkit-run` measures while its command runs and prints what ran outside the queue meanwhile. In this repository a whole `bun test` outside a run place on a node with a run policy is refused with `test-suite-outside-the-queue` (exit 75), and `test:workspaces`, `test:conformance`, `test:runtime-generations` and `test:native` take their place through `devkit-run`.
- Check every tracked `CHANGELOG.md` in `devkit-quality check` with the release engine's own reader (`readChangelogSections`): a duplicated version, a `release-tasks` block outside a heading or a malformed task list is named by file and line while it is an edit, instead of refusing the release after green gates.
- Stage a library for packing with the modes Git records — 755 for an executable file and a directory, 644 for every other file — so a checkout edited under a private umask (`rwx------`, `rw-------`) packs the same archive as a clean clone instead of failing the packed bin contract.

## 0.297.0 — 2026-12-01

- Retire push-replication (`bun run release:replicate`, `scripts/release-replicate.ts`, `scripts/release-owner-approval.ts`, `scripts/release-owner-bootstrap.ts`, `scripts/release-pull-replicas.ts`, `scripts/release-replica-staging.ts`, `/etc/stitchdevkit/replicas.json`, `node-owner-source-approval/v1`, `owner-source-update`, and the `node-origin-replica` multicall command); remove the `approve` and `replicate` stages from `bun run release`, and simplify `bun run status` to observe the publisher channel, surface and catalog without push-replica lists.
- Remove transitional brand/key migration compatibility layers for prior release environment prefixes (`readPriorReleaseEnvironmentPrefix`, `resolveReleaseEnvironmentNames`, `hasAuthenticatedPriorReleasePrefix`, `allowPriorReleasePrefix`, `priorReleasePrefix`) and prior package-manifest wire-kit namespace keys (`allowPriorManifestKey`), keeping canonical `DEVKIT_RELEASE_*` bindings and `stitchdevkit.wireService` manifests exclusively.
- Retire the one-time `devkit-quality passport --migrate` rename command, `packages/sdk/quality/src/passport-migration.ts`, `packages/sdk/quality/src/cli-passport.ts` and the `RENAMED_PASSPORT_FILES` export (extracting `owedVocabularyDeclaration` into `packages/sdk/quality/src/owed-vocabulary-declaration.ts`), while continuing to refuse `SUPERSEDED_PASSPORT_FILES` rather than defaulting.
- Accept positional `[consumer-root]` in `devkit-doctor` either before or after `--json`/`--suite` flags, and format release headroom sizes below `0.1 GiB` in `MiB` via `humanBytes` (`formatReleaseSpaceLine`) instead of printing `0.00 GiB`.
- Enforce `PORTABLE_ARTIFACT_MAX_FILES` (`100_000`) through a single-pass bounded output walker (`walkOutputTree`, `OUTPUT_TREE_COUNT_CEILING`) in `collectFiles`, `packPortableArtifact` and `gatedOutputsDigest` before hashing, refusing oversized outputs as `portable-artifact-too-many-files` with the entry count, limit and largest outputs; preserve internal relative symlinks within declared outputs across packing, delivery, verification and adoption (`artifact-symlinks.ts`, supporting Next standalone trees under Bun's isolated linker) with bounded physical symlink resolution that refuses absolute or escaping symlink chains as `symlink-in-artifact`, symlinks listed in code-unit order as the manifest schema requires, non-normalised file and symlink paths (empty, `.` or `..` segments) refused, overlapping declared outputs copied once, and a symlinked output root followed by `collectFiles` (with `buildMode: 'build-in-place'` guidance), never reads verified files through symlinked directories, and refuses pre-existing symlink ancestors in `releaseRoot` before adoption writes; and wrap `CanonicalJsonError` across release stages as `release-canonical-json-limit` naming the serialized value and stage.
- Enforce `MINIMUM_GIT_VERSION` (`2.36.0`, required for `git worktree list --porcelain -z`) in `explain` (`ExecutionCapability`/`NodeExecutionCapability`, reporting `git.status: 'unknown'` when no `gitVersion` is supplied), `first-host` (managed applications and static sites via one shared `gitVersionCheck`) and `apps doctor`, probing `git --version` under the release engine's `pathPolicy: 'bounded-system'` and refusing older or unreadable Git as `git-version-unsupported` / `git-version-unavailable` with both found and required versions; add the idempotent, deployment-lock-guarded `first-host --prepare` (`prepareFirstHostNode`) step that creates the runtime/state roots, bare repository and empty `product-release-registry/v1` in one pass without modifying an already prepared node.
- Support public npm updates and legacy `origin-suite` → npm migration directly in `devkit consumer-update` routed by `--issuer` and installed host profiles on machines configured with `surfaceUpdateSource.kind === 'github-releases'` without a local `origin-profile.json` (`npm-update.ts`, optional `npmRelease` on `ConsumerUpdateRunResultSchema`): the signed GitHub Release head authenticates the target version, while the npm tarball's integrity is checked through the registry and the `bun.lock` SRI hash rather than the release's `SHA256SUMS` (the npm and GitHub Release archives are packed separately); with `.devkit/update.lock`, exact semver rewriting, receipt-owned archive retirement, a crash-recovery backup journal kept out of application scans (restored before the next run plans, or refused as `consumer-update-npm-incomplete-backup` with the exact recovery commands), offline rollback of `node_modules` on `bun install` failure, `verifyInstalledRelease` + `assertConsumerSdkDependencies` verification, fail-closed handling of corrupt `origin-profile.json`, and explicit setup hints on unconfigured hosts.
- Add offline release key rotation (`stitch-release-keys/v1`, `release-keys.json` + `release-keys.json.sig` signed by an offline Ed25519 root key) across `devkit update` (`devkit source --github-releases <repo> --root-public-key <file>`), `contrib/install.sh` (`--root-pubkey`), `scripts/publication-guard.ts` (`--key-ring`/`--key-ring-sig`, always verifying `release-keys.json.sig` with `verifySignedReleaseKeyRing` against the publication repository and refusing `publication-guard-root-public-key-required` when no root public key is provided, plus cryptographic verification in `verifyPublicReleaseDirectory --verify --root-pubkey <file>`; `SHA256SUMS.sig` is verified against the pinned release key, or `--pubkey <file>`, in both `--assemble --sign` and `--verify`, and a signing key that is neither pinned nor in the verified ring is refused) and `scripts/release-key-ring.ts` (refusing an invalid `--now`), enforcing expiry, revocation, repository binding and a fail-closed latching anti-rollback floor (`release-key-ring-floor.json`) surfaced in pull-only `devkit status --json` (`keyRing`/`keyRingFailure`).
- Add a fast reversible working-tree dev delivery loop (`bun run dev:deliver`, `bun run dev:restore`, `bun run dev:status`, `docs/architecture/dev-delivery.md`) with the additive `--dev-build-hash` flag on `devkit-apps-install` to install into dedicated `<version>-dev.<shortHash>` generation slots without modifying signed releases, running SSH delivery and target dry-runs through one bundled remote runner (`scripts/dev-delivery/remote-cli.ts`) that reuses local delivery and `hostAppsPlatformPaths` (including macOS `apps/bin` library roots) without leaving remote state on dry-run; enforce dry-run by default, `--confirm` mutation guard, unconditional `client-node` marker refusal, `production` guard, `stitchdevkit-node` hashing on both local and SSH paths, fail-closed refusal of corrupt `dev-build.json` (`node-dev-build-invalid`), preserved manual holds, `devBuild` visibility in `devkit status --json`, signed-release replacement of an active tree dev build in `devkit update` even when the signed release carries a lower version, bounded below by the dev build's recorded previous signed release (`decideNodeUpdateWithDevBuild`; signed installs still refuse older releases and an unreadable dev-build record refuses the update as `node-dev-build-invalid`), and reversible consumer tarball delivery.
- Add `devkit-quality evidence [paths...]` and include the `evidence` step automatically in `devkit-quality check`, verifying across declared documentation roots that every `<docs>/evidence/<task>/` subfolder carries a regular JSON `evidence.json` with numeric `"version": 3` and a matching backlog task in any canonical stage (`inbox`, `planned`, `in-progress`, `icebox`, `done`), while refusing symlinks at any depth inside `<docs>/evidence/` and legacy `<docs>/proof-of-work/` directories.
- Run gate snapshots, gate stages and release-transaction candidate checkouts, installs, smoke and pack under umask `0022` with index file modes, so a root shell with a private umask such as `0077` no longer turns packed bins into `0700` files the packed-bin contract refuses.
- Publish the pinned release signing key (`keyId: stitchdevkit-release-2026-ed25519`, SPKI PEM) and its rotation policy in `README.md` (alongside usage documentation for optional `--root-pubkey` / `--root-public-key` key-ring verification; no default offline root key is embedded yet), as the signed `manifest.json` policy states, with a regression test that refuses any disagreement between `README.md`, `contrib/install.sh`, `source-github-releases.ts`, `scripts/publication-guard.ts` and `docs/architecture/publication.md`.
- Resolve Next route groups in `devkit-quality requirements-trace`: a page under a group directory such as `(site)/about/page.tsx` answers the address `/about` it serves, interception segments (`(.)`, `(..)`) and parallel slots (`@modal`) are left as they are, and two pages that serve one address from different groups are reported as a conflict naming both files.
- Upgrade the bundled `stitchkit` dependency pin to `0.136.1` (and `stitchkit-tui` to `0.5.10`).

## 0.296.0 — 2026-11-29

- Add the lightweight `stitchdevkit/release/npm` subpath (`publishTrustedNpmPackages`, `verifyTrustedNpmPackages`, `waitForNpmVisibility`, `inspectRegistryPackage`, `assertNpmProvenanceStatement`, `encodeRegistryPackageSegment`, `formatNpmPurl`, `sha512Integrity`, `sha512Hex`, `NpmPublicationError`) compatible with both Bun and pure Node ESM for npm Trusted Publishing (OIDC publish with ambient token refusal and pre-publish drift/idempotency checks), 3-surface npm visibility convergence (version document, abbreviated install packument, and single SLSA v1 `application/vnd.in-toto+json` attestation), and tokenless SLSA v1 provenance + `npm audit signatures` verification (including scoped `@scope/pkg` URL/PURL handling, explicit `workflowRef` support, isolated `0o700` verification scratch with rotating `--cache`, and exact-subject `ETARGET` retry via `foreign-text/npm.ts`), plus the `bun run publication:verify-npm` (`scripts/verify-npm-publication.ts`) verification entrypoint.
- Rewrite `contrib/install.sh` in strict POSIX `sh` (`#!/bin/sh`, clean under `shellcheck -s sh` and `dash -n`) so `sh install.sh` works across Debian/Ubuntu `dash`, macOS `/bin/sh` and `bash`; install runtime dependencies inside a same-filesystem staging directory via `bun install --production --no-save --ignore-scripts --prefer-offline` before atomic swap (with `--no-install-deps` opt-out, pure `--json` stdout, `.install-state` fast-path idempotency and honest missing-dependency repair, full rollback on failure, and `--base-url` userinfo refusal).
- Make `readNodeRunPolicy`, `readNodeRunQueuePolicy`, `resolveNodeQueueState`, `readNodeQueue` and `readNodeRunProgress` forward-compatible with newer `apps-profile.json` / `profile.json` fields and union variants (such as `surfaceUpdateSource.kind: "github-releases"`): inspect `run-envelope.json` first without reading the profile when `run-envelope.json` is absent or already declares `policy.admissionRoot`, read only `schema` and `stateRoot` via `readNodeProfileStateRoot` when a fallback `stateRoot` is needed, preserve exact file paths and failing fields in `run-envelope-unreadable` / `run-queue-policy-unreadable`, and expose optional diagnostic `detail` on `NodeQueueSnapshotSchema` `unavailable` responses.

## 0.295.0 — 2026-11-29

- Support signed public GitHub Releases (`SHA256SUMS` + Ed25519 `SHA256SUMS.sig`, verified via `node:crypto` against the embedded release public key or an explicit `--public-key` file) as a `devkit source --github-releases <owner/repo>` update authority in `runNodeUpdate`, `readNodeEngineFreshness` and `devkit-cli` without requiring a local private `origin-profile.json`, enforcing HTTPS-only transport (with loopback-only HTTP for tests), exact SHA-256 verification and non-downgrade checks.
- Publish a signed `manifest.json` (`stitch-release-manifest/v1` with stable `keyId: stitchdevkit-release-2026-ed25519`, pinned Ed25519 public key, rotation policy and `darwin/linux × arm64/x64` platform matrix) and attach `install.sh` directly inside `SHA256SUMS` + `SHA256SUMS.sig`; upgrade `contrib/install.sh` to verify Ed25519 signatures via Bun/Node `node:crypto` (working on stock macOS without Homebrew OpenSSL), enforce `--proto '=https' --proto-redir '=https'`, support `--version`, `--pubkey`, `--no-install-bun`, `--json`, `--uninstall`, atomic rollback and `~/.local/bin/devkit` shim placement, and expose `binaryVersion`, `configured` and `installationState` in `devkit status --json` so unconfigured installs do not fail on a missing host profile.
- Remove the retired `.devkit/dependencies.json` receipt path from `MANAGED_APPLICATION_PROJECT_DEFAULTS.candidate.identityFiles` so npm-mode managed applications do not fail at `stage candidate`, and detect working-tree deletions of committed `candidate.identityFiles` entries during `release:check` (`releaseTreeFilesNotCommitted`) before commit and deployment.
- Pass `allowPriorManifestKey` through `createRevisionBoundSystemdUnit` during authenticated systemd rollback and recovery of prior-prefix predecessors (verified against retained `.release.json` via `hasAuthenticatedPriorReleasePrefix`) so rolling back to historical wire-kit releases succeeds without `wire-kit-manifest-absent` while new releases continue requiring `stitchdevkit.wireService`.
- Preserve application `presentation` avatars in `createHostAppsSnapshotReader` and `readHostAppsPresentations` when active-manifest inventory is unsettled or missing (`inventory.status !== 'ok'` or inactive rows), falling back to the live `current` symlink target or the latest catalog release so dashboards keep rendering the application icon during degraded or in-progress deploys.
- Support multi-product GitHub repositories in `devkit-vendored` (`inspectVendoredArchives` / `updateVendoredArchives`) via optional `source.tagPrefix` and recent-release listing fallback (`ReleaseSource.list`), and include available `.tgz` asset names in `no-release-asset` diagnostics.
- Add `onOwnerBindingChange: 'reseal'` to `initializeOwnedLogGenerations` and enable it in `verifyInstalledRouteLogging` so intentional nginx `logRoot` / `configDigest` cutovers archive the superseded ledger (`*.superseded-<revision>.json`) and reseal a fresh frontier while default drift checks and pending rotations continue to fail closed.
- Add the `recover-unsettled-activation` operator command (`recoverUnsettledActivation`) to reconcile `rollback-incomplete` / `serving-composition-unsettled` releases by verifying live supervisor health before clearing `processActivationIntent` with an audit log (refusing dead or drifted processes), and allow `deploy --rollback <sha>` to target an unsettled active SHA without hitting the already-active deadlock.
- Add the repeatable one-shot `--retire-address <address>` CLI option to static-site `deploy` (`DeployRequestSchema.retiredAddresses`, merged for that run via `siteAddressCheckOf`) so operators can retire removed live pages without committing retired URLs into `declaration.ts` while keeping fail-closed `site-addresses-lost` and `site-addresses-retired-but-served` checks intact.

## 0.294.1 — 2026-11-29

- Adopt live PM2 and systemd predecessors bound under a prior uppercase `<PREFIX>_RELEASE_*` environment prefix during the first release on `stitchdevkit`, authenticating the prefix strictly against the predecessor's retained `.release.json` (`runtimeGenerations` and `processActivation.bindings`) so Wire-service withdrawal, `stopTimeoutMs` verification, `stopExitPolicy` enforcement and rollback succeed without manual intervention while forward planning always forces `reconcile` onto canonical `DEVKIT_RELEASE_*`.
- Support resolving `wireService` declarations from a single prior namespace key in a retained historical release's installed wire-kit `package.json` while continuing to require `stitchdevkit.wireService` for new candidates.

## 0.294.0 — 2026-11-29

- Support public npm-installed `stitchdevkit` consumers in `verifyInstalledRelease`, `verifyInstalledConsumerRelease`, `devkit-verify` (including `devkit-verify --gate`), `devkit-doctor` and `assertConsumerSdkDependencies` without requiring `.devkit/dependencies.json`, vendored `.tgz` archives or `/etc/stitchdevkit/origin-profile.json`, verifying exact semver pins across root, workspace and standalone boundary manifests (such as `scripts/release/package.json`), every boundary's `bun.lock` (`lockfileVersion >= 0`, matching section, no stale entries, consistent SRI integrity hash), and installed `node_modules/stitchdevkit/package.json` versions inside the consumer root; add `--help` / `-h` usage output to `devkit-doctor` and `devkit-verify`.
- Add `participants[].project` (auto-populated from `.passport.json` `identity.project` on `devkit-quality stamp --participant` preferring the caller checkout passport without inheriting the target document's project, overridable via `--project <key>`, and stripped/refused on public and client policies including outbox drafts), add the `rules.participantProjectSince` cutoff enforcing non-empty `project` on private AI rows and non-empty `title` on opaque `*:app/<id>` addresses, and move `requested-by` immediately after `completed` and before `participants` in `DEFAULT_FIELD_ORDER`.
- Record append-only participant attribution (`event: open | slice:<N> | close`) across observation epochs: optional `openedBy` in host baselines (`active.json`, preserving compatibility with older baselines), `--participant`/`--project` in `epoch open`, localized EN/RU attribution rows in `_template-journal.md` and `_template-slice.md`, `rules.epochParticipantSince` validation in `devkit-quality epochs` (including public/client leak refusal and closing-participant enforcement before opening the next epoch), and `devkit-quality stamp --participant` support for `docs/epochs/*.md`.
- Validate product release note and release-unit content bounds before tagging or mutating tracked files (`assertProductReleaseContentFits` / `assertCommittedReleaseContentFits` reading `.passport.json` from `HEAD`), and propagate an `AbortSignal` into local gate execution so a failed remote prewarm aborts local gates immediately without masking independent gate failures.
- Fix `devkit-quality backlog --write` self-looping on `stage-in-reference` collisions between task names and non-task document basenames by rewriting colliding references into typed `{ ref, relation, kind: task }` objects via parser-verified edits and printing actionable disambiguation hints in `ambiguous-relation-target`.
- Align `devkit-doctor` (`findStitchkitInstallations`) and release runner bundling on one canonical workspace-aware StitchKit resolver (`resolveProgramStitchkitFrom`) that traverses workspace symlinks, strips shebangs, normalizes `.bun/` isolated paths without promoting explicit foreign paths, and unfolds nested `AggregateError` causes in bundle and release invocation errors.
- Emit `AssociatedBundleIdentifiers: ["com.stitchdevkit.agent"]` in macOS LaunchAgent plists for `com.stitchdevkit.runtime-owner` (via `stitchkit/service-host` `renderLaunchdPlist`) and `com.stitchdevkit.surface-update` when launched through the signed `StitchDevKit.app` bundle, and migrate/reload existing bundle-wrapped `surface-update` plists via `bootout` + `bootstrap` (deferring self-bootout when invoked from the scheduled job itself).
- Align the root `README.md` Stitch ecosystem table with the ecosystem infographic, link `StitchDevKit`, and add captions beneath the hero, backlog and release infographics.

## 0.293.1 — 2026-11-29

- Finalize the public package, repository and host-path identity as `stitchdevkit` (**StitchDevKit** / **DevKit**) with consistent Stitch family casing (`StitchKit`, `StitchMux`, `StitchWire`, `StitchDevKit`) across source, CLI output and documentation.
- Fix Node 26 ESM compatibility in `stitchdevkit/release` by adding `with { type: 'json' }` to the `package.json` import in `rehearsal-receipt.ts` and replacing top-level Bun-only `import.meta.dir` reads in `portable-userland.ts` and `host-apps/install.ts` with `path.dirname(fileURLToPath(import.meta.url))`, guarded by live Bun and Node subpath import tests plus a structural JSON-import attribute test.
- Refresh README visual assets with studio infographics for hero, docs and backlog lifecycle, exact-SHA release lifecycle and the four-project public Stitch family.

## 0.293.0 — 2026-11-28

- Rename the package, repository and system directories to `stitchdevkit` (**StitchDevKit**) as part of the public Stitch ecosystem alongside `stitchkit`, `stitchwire` and `stitchmux`.
- Adopt concise everyday developer names across every consumer surface: `.devkit/` configuration directory (`.devkit/gate.json`, `.devkit/plugins/`, `.devkit/dependencies.json`, `.devkit/archives/`), `devkit-*` CLI binaries (`devkit-run`, `devkit-quality`, `devkit-doctor`, `devkit-verify`, `devkit-update`, `devkit-vendored`, `devkit-apps-install`), `DEVKIT_*` environment variables, `~/.config/devkit/owner.json` (`devkit-owner/v1`), `refs/devkit/*`, `refs/notes/devkit/*` and `devkit-run-*.scope`.
- Isolate Linux and macOS host runtime paths under `/etc/stitchdevkit/`, `/var/lib/stitchdevkit/`, `/usr/local/lib/stitchdevkit/`, `/run/stitchdevkit/`, `~/Library/Application Support/StitchDevKit/` and `com.stitchdevkit.*` to prevent host path collisions on shared servers.
- Remove the retired three-package legacy supply layer (`HISTORICAL_PACKAGE_NAMES`) and historical pre-split changelog archives so `stitchdevkit` ships as a clean single-package contract.
- Upgrade the bundled `stitchkit` dependency pin to `0.134.0` (and `stitchkit-tui` to `0.5.7`), switch `.github/workflows/ci.yml` to manual `workflow_dispatch`, add `--sign <key.pem>` support to `scripts/publication-guard.ts --assemble`, and document npm and signed tarball installation in `README.md`.
