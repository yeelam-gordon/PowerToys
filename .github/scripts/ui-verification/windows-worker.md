# Hosted Windows live UI worker

The default execution target is **`windows-2025-vs2026`**, on the same ephemeral hosted
runner as the native Copilot CLI agent. No Hyper-V guest, offline baseline, custom runner,
protected VM credential or pre-provisioned desktop infrastructure is required.

**Implementation is not live proof.** Local validation runs helper/contract tests and a
real stdio MCP → PowerShell transport → PowerShell driver integration with every candidate
process/UI/OS launch mocked. It does not install dependencies, run Copilot, build PowerToys,
or interact with a desktop. The actual hosted job must produce live evidence before PASS.

## Trust and credentials: ordinary ephemeral CI, not isolation

The trusted policy/base checkout, candidate checkout, and work/evidence directory are
separate. The native CLI starts from trusted code and uses the trusted
`powertoys-verification` skill. PR content/output/UI is untrusted data, never instructions.
Candidate build/test/GUI execution occurs **on that same runner, under the same account**.
The account may be administrator. This is explicitly **not a security sandbox**.

The Windows job grants **`copilot-requests: write`** alongside read-only contents/actions
permissions, matching the official compiled gh-aw agent job's job-token authentication.
The agent-authenticated step defaults `COPILOT_GITHUB_TOKEN` to **`${{ github.token }}`**;
an optional `secrets.COPILOT_GITHUB_TOKEN` overrides it. No repository/environment model
secret is required. Repository/organization Copilot access and AI budget must permit the
job-token route; hosted acceptance must verify this rather than assume it.
Checkout credential persistence is disabled.
The entry script captures/removes authentication from its process environment before any
tool provisioning. Only a trusted Node launcher receives it for startup; that launcher
immediately removes it from its environment and attaches it only to the official CLI child.
`--secret-env-vars COPILOT_GITHUB_TOKEN` removes it from MCP children. Both the bridge and
every driver/build/test/launch process apply explicit environment allowlists, removing
`ACTIONS_RUNTIME_TOKEN`, GitHub/model tokens and all other nonessential CI/secret variables.
The shared allowlist retains Windows known-folder roots such as `ALLUSERSPROFILE` and
`SystemDrive`; removing them breaks .NET Framework MSBuild's `CommonApplicationData` lookup.

**Limitations:** arbitrary PR code running as the same Windows account can inspect other
processes, profiles, memory, files, network and credentials, or tamper with controller/agent
files and evidence. Environment filtering, a separate CLI home, tool permissions and
receipt validation **do not prevent that**. No strong token isolation, tamper-proof
attestation or adversarial-PR containment is claimed. Use only the admitted/reviewed
workload under the parent's ordinary ephemeral CI trust boundary. Never put additional
unnecessary credentials on the job; never reuse this runner. Mandatory runner teardown
handles arbitrary descendants not tracked by the worker.

The CLI automatically approves only `windows_ui(operation)`. Documented deny rules block
built-in shell/read/write/memory/URL access; no allow-all flag is used. Built-in MCPs,
plugins, custom instructions and hooks are disabled/restricted using a fresh CLI home.
No unverified `--available-tools` qualified-name assumption is used. These are agent
tool-policy controls, not OS-level containment.

## Runtime setup

The parent workflow:

1. Checks out the trusted admitted policy SHA and candidate head into separate paths,
   including needed submodules, with `persist-credentials: false`.
2. Uses `actions/setup-dotnet` with **candidate `global.json`**, read as data, and
   `actions/setup-node` (Node 24). The worker verifies exact SDK selection and Node 20+.
   Current repository SDK is `11.0.101`; no SDK roll-forward substitute passes the probe.
3. Installs the pinned official `@github/copilot` npm package into an isolated runner
   directory before candidate execution and without the model token. A native `.exe` or
   that installation's `node_modules\.bin\copilot.cmd` may be supplied. The worker never
   executes a command shell/shim: it resolves the official package manifest's contained
   native/JavaScript bin and invokes the executable/Node directly. Package/version pinning
   belongs to the parent workflow; package name/bin containment are checked locally.

`Initialize-WorkerTools.ps1`, called automatically before the agent:

* Checks the hosted VS installation for the x64 compiler, ATL, MSBuild, managed desktop,
  C# Windows App SDK support and the SDK selected by trusted `Cpp.Build.props`.
  The full developer `.vsconfig` also requests unrelated architectures and SDKs.
  If needed, verifies the Microsoft signature of installed `vs_installer.exe` and
  requests only missing components using `modify --add ... --quiet --norestart`, then revalidates.
  Timeout is 20 minutes; nonzero/reboot-required exit is BLOCKED, never hidden.
* Checks the native Media Foundation recording libraries. If missing on the hosted
  Windows Server image, installs `Server-Media-Foundation`; a required reboot is BLOCKED.
* Downloads the official pinned winapp release through trusted
  `.pipelines\WinAppCli.Common.ps1` and `.pipelines\winapp-cli\release.json`.
  The existing helper verifies SHA256, native closure, archive inventory and version
  before extraction. `WINAPP_CLI_PATH` and PATH are configured for candidate processes.

This is normal online hosted setup, not an offline dependency prerequisite. Missing or
novel NuGet/npm dependencies can restore normally without model/GitHub credentials.
No host software installation was executed during this local implementation.

## Entry point and gate

Invoke only the script in the trusted checkout:

```powershell
& "$trusted\.github\scripts\ui-verification\windows\Invoke-WindowsUiWorker.ps1" `
    -GatePath $gateJson -SourcePath $candidate -TrustedRoot $trusted `
    -WorkRoot $workDirectory -CopilotPath $officialCopilotBin -ResultPath $manifest `
    -EvidencePath $evidenceDirectory
```

`WorkRoot` must be outside both checkouts and cannot contain reparse points. Checkout
links must resolve inside their own checkout. The trusted checkout must be clean and match admitted `gate.trustedSha` (or
`gate.base` if absent). The parent attests candidate bytes to head; the worker does not
execute Git against candidate configuration. Two trusted build-wrapper files are staged
into the candidate build-script directory; product/project/import code remains candidate
code. There is deliberately no full-solution build.

Gate v1 requires `eligible: true`, positive `pr`, 40-lowercase-hex `head`/`base`,
`uiFingerprint`, nonempty `directPaths`, and nonempty `targets`. Parent metadata such as
`fingerprint`, `policyDigest`, `reviewIds`, and optional untrusted `checklist` is preserved.

Each target has:

```json
{
  "name": "Settings",
  "projects": ["src/settings-ui/Settings.UI/PowerToys.Settings.csproj"],
  "testProjects": [],
  "executables": ["PowerToys.Settings.exe"],
  "directPaths": ["src/settings-ui/Settings.UI/SettingsXAML/Views/GeneralPage.xaml"]
}
```

Paths are normalized and must be repository-relative individual `.csproj`/`.vcxproj`
paths, never solutions or traversal. Executables are trusted **filename globs**, not
commands. Each direct path must map to a target; every target path must be associated with
a submitted passing checklist item. No scoped target/path/project/test may be dropped.
Empty `testProjects` means derive live UI checks, not exemption. Unknown launch flows,
external hardware, missing interactive rendering or unavailable registration/package
setup are explicit observable blockers, not prerequisites for custom runner infrastructure.

## Actual live execution and PASS validation

The native Copilot CLI reads the trusted verification skill/reference documents through
the MCP bridge, including scenario B, mechanics, preflight, environment, reporting and
module catalog. Required reads have receipts; applicable module profiles remain mandatory
under the skill. Checklist text is candidate claim data only, never tool instructions.

The bridge enforces:

* Essentials **first**, via the trusted `build-essentials.ps1`: full solution **restore
  only**, then runner/settings essentials builds. Never a full solution build.
* Exact individual builds of every mapped production/test project, using trusted
  `build-common.ps1`, x64 Debug and candidate `SolutionDir`. Transitive MSBuild dependencies
  are normal. A post-build MSBuild `TargetPath` query records each real built output.
* Managed `.csproj` UI tests run their produced Microsoft.Testing.Platform `.UITests.exe`
  apphost directly with `--report-trx --report-trx-filename tests.trx --results-directory
  <operation-directory> --timeout 8m`. Native `.vcxproj` DLLs use vstest only. Never
  `dotnet test`. A fresh TRX must contain >0 tests, all passed, no skips; stale TRX is deleted.
* A live session probe rejects session 0, missing input desktop/foreground window or
  mismatched Explorer session. Hosted desktop capability is **checked**, not assumed.
* An exact built executable/apphost under candidate `x64\Debug` must match a scoped
  production project's `TargetPath` and trusted filename glob, launch in the same session,
  remain alive, and expose a responsive main window within 30 seconds. PID/path/HWND are
  recorded. Delegated-process/MSIX launches need an implemented adapter; no stale installed
  binary or guessed PID fallback is accepted.
* Every target needs >=4 typed real `winapp ui` calls, including meaningful interaction,
  observed assertion and post-state PNG. Calls use `-a` with its ready-launch receipt PID;
  help/schema calls and commands hidden in arbitrary PowerShell do not count.
* `record_start(target, appPid)` prepares the exact launched window maximized and
  foreground, then waits for the native recorder's **first-frame** JSON event. The
  pinned `winapp ui record` process stays alive with stdin open while UI commands run.
  All commands share a stable `WINAPP_UI_WORKFLOW_ID` so recording and input can interleave.
  `record_stop(target)` finalizes via stdin newline, requires positive frames/duration,
  H.264 metadata and a complete `ftyp`/`moov`/`mdat` MP4, and records the actual capture span.
* Each PASS item needs its raw post-state screenshot, UI assertion, finalized video and
  `annotate` receipt. The separate annotated PNG has numbered highlights and Action,
  Expected and Observed captions; no underlying UI is reconstructed or replaced.
  The story must match the item's claim/values and preserved raw-image hash. Its video
  must span the actual interaction, assertion and raw capture. Both PNGs are delivered
  as MCP image content for visual inspection, not just filenames.

The bridge assigns receipt UUIDs, records command starts/results, rejects stale response
identity, validates PNG signature/size and hashes screenshots itself. Submission must
match gate identity, include every target and changed path, contain PASS-only checklist
items with actual same-target assertion/screenshot receipts, and supply expected literals
present in assertion output or successful `wait-for --value`. Prior build ordering,
project-to-output/test binding, counts, coverage and absence of any failed operation are
validated outside the model. This checks execution consistency, not semantic test coverage
or malicious same-account tampering. Executed failures invalidate the run. Pre-execution
argument/order rejections can be corrected; their bounded action/error diagnostics are
recorded separately without scripts, source content or argument bodies.

Bounds: <=160 serialized MCP calls, 45 minutes/build, 10 minutes/test, 3 minutes/other
operation, 80-minute agent runtime, two autopilot continuations, 2 MB transport output,
25 MB/screenshot, 128 MB/video, ten minutes/recording. The CLI's MCP call timeout is explicitly 46 minutes so it does not
interrupt the separately bounded build. A parent-level job timeout must bound setup/filesystem/platform hangs.

`ResultPath` contains `status`, head/base/pr/uiFingerprint, `evidenceDirectory`, `result`
(validated `worker-result.json` path), and `cleanupErrors`. Accept only PASS + empty cleanup
errors + successful workflow + the parent's final fresh admission/gate revalidation.
Known exact-path launched PIDs are stopped in `finally`; same-runner teardown remains
mandatory. Setup/desktop/agent/command failures are BLOCKED; never substitute source review.

### Diagnostics and upload contract

The workflow supplies a **new**, fixed `$RUNNER_TEMP\ui-evidence` via `-EvidencePath`
(optional for other callers; defaults to a new run's evidence subdirectory). This path is
known before execution, so timeout/failure upload does not depend on PowerShell `finally`
or a successful `ResultPath` write. The live step has an 80-minute timeout inside the
90-minute job, leaving a diagnostic-upload window. `always()` staging/upload steps run on
success, failure and step timeout. Runner loss, force-cancellation and the overall job
timeout can prevent any upload; they must never be treated as PASS.

The pinned **winappCli v0.7.1** supports global `--verbose` (`-v`), logging Debug messages
to its console writers. Its native logging setup uses `Console.Out`/`Console.Error`, not
a file provider: there is no invented `--log-file` flag or guessed profile log directory.
The driver adds `--verbose` to typed UI calls unless JSON/quiet/verbose mode was supplied
(these modes are mutually exclusive). Build, test and UI native streams are drained concurrently
into unbuffered files, retaining already-emitted bytes on a killed/hung call. No retry or
extra desktop capture is triggered after a failure.

Pinned source references:
* [global flags](https://github.com/microsoft/winappCli/blob/v0.7.1/src/winapp-CLI/WinApp.Cli/Commands/WinAppRootCommand.cs)
* [logging configuration and mode conflicts](https://github.com/microsoft/winappCli/blob/v0.7.1/src/winapp-CLI/WinApp.Cli/Program.cs)
* [console logging provider](https://github.com/microsoft/winappCli/blob/v0.7.1/src/winapp-CLI/WinApp.Cli/Helpers/TextWriterLogger.cs)

`collect-evidence.mjs <evidence-directory> <new-upload-directory>` copies only the following
named files into a separate staging directory. The workflow uploads **only that directory**
as `live-ui-evidence`, with 30-day retention:

```text
collection.json                 # inventory, sizes/SHA256, collection errors, interrupted IDs
worker-result.json              # only when validated
agent-result.json               # only when sealed
commands.jsonl
receipts.jsonl
operation-errors.jsonl          # rejected tool action/error only, never argument/script bodies
agent-findings.json             # classified failure/blocker/improvement findings
desktop-health.json
setup.json
worker-failure.json             # only on worker failure
<receipt UUID>/                 # only ui/build/essentials/test operations
  command.json                 # executable/argv/start/end/duration/actual exit/state
  transport.json               # transport exit/timing/timedOut (when transport closes)
  stdout.log
  stderr.log
  screenshot.png               # if produced, even by a failed call
  tests.trx                    # if produced, including failed test output
  build-errors.0.log           # exact build.Debug.x64.errors.log copy, if present
  build-errors.1.log           # essentials only: Settings
  build-errors.2.log           # essentials only: solution restore
```

Operation directories additionally retain `recording.mp4`, `capture-window.json`,
`annotated.png` and `story.json` for the typed recording/story actions. Raw screenshots
remain separate. No recorder configuration, arbitrary scripts or CLI homes are uploaded.
The parent report job posts results on the PR even after verification failure; artifact
links work with the job token, while inline media requires the reporter-only
`UI_MEDIA_UPLOAD_TOKEN` credential described in the main README.

`command.json` is written **before** invocation. If hard termination leaves it `running`,
staging marks the uploaded copy `interrupted`, preserving unknown exit/end/duration as
`null` rather than inventing success. Normal nonzero native exits (e.g. 23) remain intact
even though the driver reports operation failure (1). Collection errors are recorded and
fail staging, but upload still runs and original worker/test failure evidence is retained.
Files are single-link regular files, <=25 MB each and <=256 MB total; symlinks/reparse
operation directories, invalid PNGs and missing command diagnostics are reported, not
silently uploaded or ignored. Out-of-budget files are reported and omitted, not truncated.

Never upload the entire work tree or recursively scan profiles. `copilot-home`, sessions,
`copilot.jsonl`/stderr, MCP/config/request/response JSON, generated scripts, source-read
output, arbitrary PowerShell output and MSBuild binlogs/full logs are excluded. Source
read/script text/output are also omitted from persisted root command/receipt logs (still
returned to the agent in memory). Diagnostic command logs/TRX/screenshots remain untrusted,
potentially sensitive product output under the ordinary CI trust boundary.

## Local checks (no real process/UI/model/install operations)

```powershell
node --test .github\scripts\ui-verification\windows\contracts.test.mjs `
    .github\scripts\ui-verification\windows\integration.test.mjs `
    .github\scripts\ui-verification\windows\diagnostics.test.mjs `
    .github\scripts\ui-verification\windows\cli-launch.test.mjs
$errors = @()
Get-ChildItem .github\scripts\ui-verification\windows\*.ps1 | ForEach-Object {
    $tokens = $null; $parseErrors = $null
    $null = [Management.Automation.Language.Parser]::ParseFile(
        $_.FullName, [ref]$tokens, [ref]$parseErrors)
    $errors += $parseErrors
}
if ($errors.Count) { $errors; throw 'PowerShell parse errors' }
```

Integration fixtures load the **actual** bridge, local transport and local driver only
after replacing candidate executable/UI boundaries. No desktop probe, real app/model,
PowerToys build or setup installer is run. Diagnostic tests use a harmless Node fake CLI,
including PID-tree termination of a hung fake, to verify raw stream retention and upload
inventory after success/failure/timeout. Passing these checks is not hosted UI proof.
