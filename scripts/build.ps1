# Builds the web UI and KERF on Windows: kerf.exe (double-click: opens the desk, no console window)
# and kerf.com, its console twin for the command line (`kerf doctor` runs kerf.com, since Windows
# tries .COM before .EXE).
#
#   .\scripts\build.ps1            release build. If DEFAULT_BUILDER_ADDRESS in
#                                  crates\kerf\src\config.rs is empty (a fork that removed it),
#                                  this becomes a LOCAL TEST build with the developer feature
#                                  `dev-allow-empty-builder`, clearly labeled and not for
#                                  distribution.
#   .\scripts\build.ps1 -Strict    exactly what the release workflow builds: no developer features,
#                                  ever. It checks the builder address and REPO_URL in the source,
#                                  and after the build asks the binary itself what it carries
#                                  (`kerf build-info`). Without a valid address it stops with an
#                                  explanation (and the compiler refuses too: a const assertion in
#                                  config.rs).
#   .\scripts\build.ps1 -SelfTest  proves that refusal without building anything for real: tells
#                                  the compiler to expect no address, the zero address and a
#                                  foreign one (KERF_BUILDER_ADDRESS), and checks that each stops
#                                  a release build while the committed address passes.
#
# KERF_BUILDER_ADDRESS in the environment says which address the build must carry. It can only
# refuse a build, never change the address.
#
# Uses the default Rust toolchain when the MSVC linker is available. Otherwise it falls back to
# the `x86_64-pc-windows-gnullvm` toolchain, which links with the LLD bundled in Rust and needs
# neither Visual Studio Build Tools nor administrator rights (see .cargo/config.toml).
#
# Works in Windows PowerShell 5.1 and PowerShell 7. Native tools (npm, rustup, cargo) write
# progress to stderr; success is judged by their exit code, never by stderr output.

param(
    # Never add developer features: fail if the builder address is not set.
    [switch]$Strict,
    # Check that a release build without a valid builder address is refused.
    [switch]$SelfTest
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$publishedRepo = 'https://github.com/kerfdesk/kerf'

function Invoke-Native {
    param([Parameter(Mandatory)][string]$What, [Parameter(Mandatory)][scriptblock]$Command)
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        & $Command 2>&1 | ForEach-Object { "$_" }
    } finally {
        $ErrorActionPreference = $previous
    }
    if ($LASTEXITCODE -ne 0) { throw "$What failed (exit code $LASTEXITCODE)" }
}

# 0x + 40 hex digits, not all zero: the zero address receives nothing (the compiler refuses it too).
function Test-BuilderAddress {
    param([string]$Address)
    return ($Address -match '^0[xX][0-9a-fA-F]{40}$') -and -not ($Address -match '^0[xX]0{40}$')
}

# The builder address decides what kind of build this is, so check it before compiling anything.
$configRs = Join-Path $root 'crates\kerf\src\config.rs'
$line = Select-String -Path $configRs -Pattern '^pub const DEFAULT_BUILDER_ADDRESS: &str = "(.*)";' | Select-Object -First 1
if (-not $line) { throw "DEFAULT_BUILDER_ADDRESS not found in $configRs" }
$address = $line.Matches[0].Groups[1].Value.Trim()
$addressOk = Test-BuilderAddress $address
$repoLine = Select-String -Path $configRs -Pattern '^pub const REPO_URL: &str = "(.*)";' | Select-Object -First 1
$repo = if ($repoLine) { $repoLine.Matches[0].Groups[1].Value.Trim() } else { '' }

$toolchain = @()
$hasMsvc = $false
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
if (Test-Path $vswhere) {
    $found = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
    if ($found) { $hasMsvc = $true }
}
if (-not $hasMsvc) {
    Write-Host 'MSVC linker not found: using the x86_64-pc-windows-gnullvm toolchain.'
    Invoke-Native 'rustup toolchain install' { rustup toolchain install stable-x86_64-pc-windows-gnullvm --profile minimal }
    $toolchain = @('+stable-x86_64-pc-windows-gnullvm')
}

# Whether `cargo check --release` goes through with this expectation in the environment.
function Test-ReleaseCheck {
    param([string]$Expected)
    $before = $env:KERF_BUILDER_ADDRESS
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $env:KERF_BUILDER_ADDRESS = $Expected
        $output = (& cargo @toolchain check --release --locked -p kerf 2>&1 | ForEach-Object { "$_" }) -join "`n"
        return [pscustomobject]@{ Passed = ($LASTEXITCODE -eq 0); Output = $output }
    } finally {
        $ErrorActionPreference = $previous
        if ($null -eq $before) { Remove-Item Env:KERF_BUILDER_ADDRESS -ErrorAction SilentlyContinue } else { $env:KERF_BUILDER_ADDRESS = $before }
    }
}

if ($SelfTest) {
    if (-not $addressOk) { throw "Self-test needs a tree with a valid DEFAULT_BUILDER_ADDRESS (found '$address')" }
    Push-Location $root
    try {
        $failed = 0
        # Windows cannot pass an empty variable, so "no address" is spelled `none` here; CI on
        # Linux checks the empty string as well.
        foreach ($expected in 'none', '0x0000000000000000000000000000000000000000', '0x00000000000000000000000000000000000000b1') {
            $result = Test-ReleaseCheck $expected
            if ($result.Passed) {
                Write-Host "FAIL: a release build expecting '$expected' compiled" -ForegroundColor Red
                $failed++
            } elseif ($result.Output -notmatch 'set DEFAULT_BUILDER_ADDRESS') {
                Write-Host "FAIL: expecting '$expected' failed for another reason:" -ForegroundColor Red
                Write-Host $result.Output
                $failed++
            } else {
                Write-Host "ok: a release build expecting '$expected' is refused by the compiler"
            }
        }
        $result = Test-ReleaseCheck $address
        if ($result.Passed) {
            Write-Host "ok: a release build expecting the committed address $address compiles"
        } else {
            Write-Host 'FAIL: the committed address is refused:' -ForegroundColor Red
            Write-Host $result.Output
            $failed++
        }
    } finally { Pop-Location }
    if ($failed -gt 0) { throw "Self-test failed: $failed check(s)" }
    Write-Host 'Self-test passed: no release build without the builder address.'
    exit 0
}

$features = @()
if (-not $addressOk) {
    if ($Strict) {
        Write-Host ''
        Write-Host 'Strict release build refused: DEFAULT_BUILDER_ADDRESS is not set.' -ForegroundColor Red
        Write-Host "  Set it in $configRs to the builder's address (0x + 40 hex digits)."
        Write-Host '  A release build without it would trade without the fee that funds KERF, so it does not exist.'
        Write-Host '  For a local test build without an address, run .\scripts\build.ps1 (without -Strict).'
        exit 1
    }
    if ($address) { throw "DEFAULT_BUILDER_ADDRESS in $configRs is not a valid address: '$address' (expected 0x + 40 hex digits, not all zero)" }
    $features = @('--features', 'dev-allow-empty-builder')
    Write-Host 'LOCAL TEST BUILD: no builder address compiled in (feature dev-allow-empty-builder). Not for distribution.' -ForegroundColor Yellow
}
if ($Strict) {
    if ($repo -ne $publishedRepo) {
        Write-Host ''
        Write-Host "Strict release build refused: REPO_URL in $configRs is '$repo', not $publishedRepo." -ForegroundColor Red
        exit 1
    }
    $expected = $env:KERF_BUILDER_ADDRESS
    if ($null -ne $expected -and $expected -ne $address) {
        Write-Host ''
        Write-Host "Strict release build refused: KERF_BUILDER_ADDRESS expects '$expected', the source carries $address." -ForegroundColor Red
        Write-Host '  The variable can only refuse a build; it never changes the address.'
        exit 1
    }
}

Push-Location (Join-Path $root 'ui')
try {
    if (-not (Test-Path 'node_modules')) { Invoke-Native 'npm install' { npm install --no-audit --no-fund } }
    Invoke-Native 'UI build' { npm run build }
} finally { Pop-Location }

Push-Location $root
try {
    Invoke-Native 'cargo build' { cargo @toolchain build --release --locked -p kerf @features }
    Copy-Item -Force (Join-Path $root 'target\release\kerf-cli.exe') (Join-Path $root 'target\release\kerf.com')
} finally { Pop-Location }

if ($Strict) {
    # What the binary says it carries, not what the source says.
    $info = & (Join-Path $root 'target\release\kerf-cli.exe') build-info
    if ($LASTEXITCODE -ne 0) { throw 'kerf build-info failed' }
    foreach ($wanted in "builder=$address", "repo=$publishedRepo", 'kind=release build') {
        if ($info -notcontains $wanted) { throw "the binary does not report '$wanted': $($info -join '; ')" }
    }
}

Write-Host ''
$exe = Get-Item (Join-Path $root 'target\release\kerf.exe')
$kind = if ($addressOk) { "release, builder $address" } else { 'LOCAL TEST build, no builder address - not for distribution' }
Write-Host "Built: $($exe.FullName) ($($exe.Length.ToString('N0')) bytes = $([math]::Round($exe.Length / 1MB, 2)) MiB, icon embedded)"
Write-Host "       $(Join-Path $root 'target\release\kerf.com') (console twin for the command line)"
Write-Host "       kind: $kind"
