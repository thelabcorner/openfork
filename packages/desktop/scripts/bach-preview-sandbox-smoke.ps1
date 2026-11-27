# Only run inside Windows Sandbox (WDAGUtilityAccount).
# Do not use this script on a normal Windows account: it performs a real
# install/uninstall, but ONLY inside the disposable guest.
$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

if ($env:USERNAME -ne "WDAGUtilityAccount" -or
    $env:USERPROFILE -ne "C:\Users\WDAGUtilityAccount") {
  throw "REFUSED: this script may execute only as WDAGUtilityAccount in Windows Sandbox."
}
$installer = "C:\OpenForkPreviewInput\OpenFork-Dev-Fast-PREVIEW-win-x64.exe"
$destination = "C:\OpenForkPreviewResults\SMOKE_RESULT.json"
$appID = "ai.openfork.desktop.dev.bach.preview"
$registry = "HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\$appID"
$installed = Join-Path $env:LOCALAPPDATA ("Programs\" + $appID)
$userData = Join-Path $env:APPDATA "ai.openfork.desktop.dev"
$sentinel = Join-Path $userData "sandbox-bach-uninstall-preservation.txt"
$sentinelContent = "openfork-bach-sandbox-user-data-must-survive"
$result = [ordered]@{
  schemaVersion = 1
  context = "Windows Sandbox/WDAGUtilityAccount"
  success = $false
  startedAt = (Get-Date).ToUniversalTime().ToString("o")
  installed = $false
  uninstallCompleted = $false
  preservedUserData = $false
  checks = @()
  errors = @()
}
function Assert-Check([bool]$condition, [string]$explanation) {
  if (!$condition) { throw "FAILED: $explanation" }
  $result.checks += $explanation
}
function Run-Silently([string]$program, [string[]]$arguments) {
  $p = Start-Process -FilePath $program -ArgumentList $arguments -Wait -PassThru
  if ($p.ExitCode -ne 0) { throw "$program exited $($p.ExitCode)" }
}

try {
  Assert-Check (Test-Path -LiteralPath $installer -PathType Leaf) "Preview setup is mounted read-only"
  Assert-Check (!(Test-Path -LiteralPath $registry)) "Isolated preview uninstall identity is absent before installation"
  Assert-Check (!(Test-Path -LiteralPath $installed)) "Isolated preview program directory is absent"
  New-Item -ItemType Directory -Path $userData -Force | Out-Null
  [IO.File]::WriteAllText($sentinel, $sentinelContent)
  $preData = (Get-FileHash -LiteralPath $sentinel -Algorithm SHA256).Hash

  $watch = [Diagnostics.Stopwatch]::StartNew()
  Run-Silently $installer @("--silent")
  $watch.Stop()
  $result.installSeconds = [math]::Round($watch.Elapsed.TotalSeconds, 3)
  Assert-Check (Test-Path -LiteralPath $registry) "Bach registered a distinct HKCU uninstall entry"
  Assert-Check (Test-Path -LiteralPath (Join-Path $installed "OpenFork Dev.exe") -PathType Leaf) "Installed Electron executable exists"
  Assert-Check (Test-Path -LiteralPath (Join-Path $installed "resources\app.asar") -PathType Leaf) "Installed ASAR exists"
  Assert-Check (Test-Path -LiteralPath (Join-Path $installed "resources\openfork-cli.exe") -PathType Leaf) "Installed native CLI exists"
  Assert-Check (Test-Path -LiteralPath (Join-Path $installed "resources\tunnel\tunnel-client.exe") -PathType Leaf) "OXP tunnel executable exists"
  Assert-Check (Test-Path -LiteralPath (Join-Path $installed "resources\cloudflared\cloudflared.exe") -PathType Leaf) "Cloudflared executable exists"
  $entry = Get-ItemProperty -LiteralPath $registry -ErrorAction Stop
  Assert-Check ($entry.DisplayName -eq "OpenFork Dev Bach Preview") "Uninstall registration uses isolated preview display name"
  $result.installed = $true

  # Do not launch OpenFork: Electron currently retains the normal Dev backend
  # identity, so launching is a separate scenario needing full user-data,
  # OXP, sidecar, and notification isolation.
  $uninstaller = Join-Path $installed "uninstall.exe"
  Assert-Check (Test-Path -LiteralPath $uninstaller -PathType Leaf) "Bach installed its own uninstaller"
  $watch.Restart()
  Run-Silently $uninstaller @("--silent")
  $watch.Stop()
  $result.uninstallSeconds = [math]::Round($watch.Elapsed.TotalSeconds, 3)
  Assert-Check (!(Test-Path -LiteralPath $registry)) "Bach removed only the preview uninstall registration"
  Assert-Check (!(Test-Path -LiteralPath (Join-Path $installed "OpenFork Dev.exe"))) "Bach removed installed application binaries"
  $result.uninstallCompleted = $true
  $result.preservedUserData = ((Test-Path -LiteralPath $sentinel) -and
    (Get-FileHash -LiteralPath $sentinel -Algorithm SHA256).Hash -eq $preData)
  Assert-Check $result.preservedUserData "Original OpenFork Dev user data survived preview install and uninstall"
  $result.success = $true
} catch {
  $result.errors += $_.Exception.Message
} finally {
  $result.completedAt = (Get-Date).ToUniversalTime().ToString("o")
  $result | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $destination -Encoding UTF8
}
if (!$result.success) { exit 1 }
exit 0
