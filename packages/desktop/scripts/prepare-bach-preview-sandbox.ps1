# Creates a Windows Sandbox (.wsb) test with read-only installer mapping.
# No installation is performed on the host. -Launch is strictly opt-in and
# requires Containers-DisposableClientVM already enabled (never enables it).
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Installer,
  [switch]$Launch
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest
$installerFile = Get-Item -LiteralPath $Installer -ErrorAction Stop
if ($installerFile.Name -ne "OpenFork-Dev-Fast-PREVIEW-win-x64.exe") {
  throw "Refusing a non-preview installer: $($installerFile.Name)"
}
$archive = $installerFile.DirectoryName
$receiptPath = Join-Path $archive "BUILD_PROVENANCE.json"
$receipt = Get-Content -LiteralPath $receiptPath -Raw | ConvertFrom-Json
if ($receipt.engine -ne "bach" -or $receipt.appId -ne "ai.openfork.desktop.dev.bach.preview") {
  throw "Bach preview provenance or identity does not match the expected sandbox test"
}
$digest = (Get-FileHash -LiteralPath $installerFile.FullName -Algorithm SHA256).Hash
if ($digest -ne $receipt.sha256) { throw "Installer SHA-256 differs from the signed-off build receipt" }

$guestScript = Join-Path $PSScriptRoot "bach-preview-sandbox-smoke.ps1"
if (!(Test-Path -LiteralPath $guestScript -PathType Leaf)) { throw "Guest test script is missing" }
$guestTarget = Join-Path $archive "sandbox-guest.ps1"
Copy-Item -LiteralPath $guestScript -Destination $guestTarget -Force

# Results must be on a distinct mapped folder. The installer folder is
# read-only inside Sandbox and contains no live user's application data.
$resultFolder = Join-Path (Split-Path $archive -Parent) ("sandbox-results-" + (Split-Path $archive -Leaf))
New-Item -ItemType Directory -Path $resultFolder -Force | Out-Null

$xml = @"
<Configuration>
  <vGPU>Disable</vGPU>
  <Networking>Disable</Networking>
  <ClipboardRedirection>Disable</ClipboardRedirection>
  <PrinterRedirection>Disable</PrinterRedirection>
  <MappedFolders>
    <MappedFolder>
      <HostFolder>$([Security.SecurityElement]::Escape($archive))</HostFolder>
      <SandboxFolder>C:\OpenForkPreviewInput</SandboxFolder>
      <ReadOnly>true</ReadOnly>
    </MappedFolder>
    <MappedFolder>
      <HostFolder>$([Security.SecurityElement]::Escape($resultFolder))</HostFolder>
      <SandboxFolder>C:\OpenForkPreviewResults</SandboxFolder>
      <ReadOnly>false</ReadOnly>
    </MappedFolder>
  </MappedFolders>
  <LogonCommand>
    <Command>powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File C:\OpenForkPreviewInput\sandbox-guest.ps1</Command>
  </LogonCommand>
</Configuration>
"@
[xml]$validated = $xml
if ($validated.Configuration.MappedFolders.MappedFolder.Count -ne 2) {
  throw "Windows Sandbox configuration must contain exactly two mappings"
}
$wsb = Join-Path $archive "OpenFork-Bach-Preview-Smoke.wsb"
[IO.File]::WriteAllText($wsb, $xml, (New-Object Text.UTF8Encoding($false)))
Write-Output "Windows Sandbox smoke config: $wsb"
Write-Output "Read-only preview installer source: $archive"
Write-Output "Sandbox results destination: $resultFolder"
Write-Output "Sandbox feature is not changed. No installer was executed on this host."

if ($Launch) {
  $feature = Get-WindowsOptionalFeature -Online -FeatureName "Containers-DisposableClientVM" -ErrorAction Stop
  if ($feature.State -ne "Enabled") {
    throw "Windows Sandbox is disabled. Refusing to enable a Windows feature or initiate a reboot automatically."
  }
  Start-Process -FilePath $wsb
  Write-Output "Launched isolated Windows Sandbox; read SMOKE_RESULT.json under $resultFolder after the guest run."
}
