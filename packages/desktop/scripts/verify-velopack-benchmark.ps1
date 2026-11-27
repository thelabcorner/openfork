# Verify a Velopack full .nupkg against the exact assembled OpenFork
# directory. Never runs a setup program, changes registry entries, or extracts
# payloads onto the host.
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$SourceDirectory,
  [Parameter(Mandatory = $true)][string]$Package
)

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$src = (Resolve-Path -LiteralPath $SourceDirectory).ProviderPath.TrimEnd('\')
$nupkg = (Resolve-Path -LiteralPath $Package).ProviderPath
$zip = [System.IO.Compression.ZipFile]::OpenRead($nupkg)
$sha = [System.Security.Cryptography.SHA256]::Create()
$started = [System.Diagnostics.Stopwatch]::StartNew()
[int]$matched = 0
[long]$totalBytes = 0
$problems = New-Object 'System.Collections.Generic.List[string]'
$extras = New-Object 'System.Collections.Generic.List[string]'

try {
  $entries = @{}
  foreach ($entry in $zip.Entries) {
    if (!$entry.FullName.StartsWith('lib/app/', [StringComparison]::OrdinalIgnoreCase)) { continue }
    if ($entry.FullName.EndsWith('/')) { continue }
    $name = $entry.FullName.Substring(8).ToLowerInvariant()
    if ($entries.ContainsKey($name)) { $problems.Add("Duplicate archive path: $name") }
    $entries[$name] = $entry
  }
  $expected = @{}
  foreach ($file in (Get-ChildItem -LiteralPath $src -Recurse -File)) {
    $name = $file.FullName.Substring($src.Length + 1).Replace('\', '/').ToLowerInvariant()
    if ($expected.ContainsKey($name)) { $problems.Add("Duplicate source path: $name"); continue }
    $expected[$name] = $true
    if (!$entries.ContainsKey($name)) { $problems.Add("Missing archive entry: $name"); continue }
    $entry = $entries[$name]
    if ($entry.Length -ne $file.Length) { $problems.Add("Size mismatch: $name"); continue }
    $original = [System.IO.File]::OpenRead($file.FullName)
    try { $originalHash = [BitConverter]::ToString($sha.ComputeHash($original)) } finally { $original.Dispose() }
    $extracted = $entry.Open()
    try { $archiveHash = [BitConverter]::ToString($sha.ComputeHash($extracted)) } finally { $extracted.Dispose() }
    if ($originalHash -ne $archiveHash) { $problems.Add("SHA-256 mismatch: $name"); continue }
    $matched++
    $totalBytes += $file.Length
  }
  foreach ($key in $entries.Keys) {
    if ($expected.ContainsKey($key)) { continue }
    if ($key -eq 'squirrel.exe' -or $key -eq 'sq.version' -or $key.EndsWith('_executionstub.exe')) {
      $extras.Add($key)
      continue
    }
    $problems.Add("Unexpected archive file: $key")
  }
} finally {
  $started.Stop()
  $sha.Dispose()
  $zip.Dispose()
}

$result = [ordered]@{
  success = $problems.Count -eq 0
  matchedFiles = $matched
  matchedBytes = $totalBytes
  archiveAdditions = @($extras)
  problems = @($problems)
  elapsedSeconds = [math]::Round($started.Elapsed.TotalSeconds, 3)
}
$result | ConvertTo-Json -Depth 4 -Compress
if ($problems.Count) { exit 1 }
