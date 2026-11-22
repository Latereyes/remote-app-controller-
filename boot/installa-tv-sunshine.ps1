<#
  Fa accendere la TV a Sunshine prima di ogni stream: aggiunge boot\accendi-tv.ps1 in testa ai
  global_prep_cmd di sunshine.conf (con una copia di sicurezza accanto) e riavvia il servizio di Sunshine.
  Se la TV è già collegata lo script esce subito, quindi non rallenta lo stream.

  Va eseguito da amministratore (sunshine.conf sta in Programmi):
    powershell -ExecutionPolicy Bypass -File installa-tv-sunshine.ps1
  -Uninstall  toglie la voce
#>
param([switch]$Uninstall, [switch]$NoRestart, [string]$Conf = 'C:\Program Files\Sunshine\config\sunshine.conf')

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$script = Join-Path $here 'accendi-tv.ps1'

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin -and -not $NoRestart) { Write-Output 'Serve PowerShell come amministratore.'; exit 1 }
if (-not (Test-Path $Conf)) { Write-Output "sunshine.conf non trovato: $Conf"; exit 1 }

$cmd = "powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File $script"
# Voce in JSON come la scrive Sunshine (backslash raddoppiati)
$entry = '{"do":"' + $cmd.Replace('\', '\\') + '","undo":"","elevated":false}'
$marker = 'accendi-tv.ps1'

$lines = [IO.File]::ReadAllLines($Conf)
$i = [Array]::FindIndex($lines, [Predicate[string]] { param($l) $l -match '^\s*global_prep_cmd\s*=' })
$current = if ($i -ge 0) { $lines[$i] } else { '' }

if ($Uninstall) {
  if ($current -notmatch [regex]::Escape($marker)) { Write-Output 'Niente da togliere.'; exit 0 }
  $lines[$i] = $current.Replace($entry + ',', '').Replace(',' + $entry, '').Replace($entry, '')
  if ($lines[$i] -match '=\s*\[\s*\]\s*$') { $lines = @($lines | Where-Object { $_ -ne $lines[$i] }) }
} else {
  if ($current -match [regex]::Escape($marker)) { Write-Output 'Già installato.'; exit 0 }
  if ($i -ge 0) {
    $lines[$i] = $current -replace '=\s*\[\s*', ('= [' + $entry.Replace('$', '$$') + $(if ($current -match '=\s*\[\s*\]') { '' } else { ',' }))
  } else {
    $lines += "global_prep_cmd = [$entry]"
  }
}

$backup = "$Conf.prima-tv-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
Copy-Item $Conf $backup
[IO.File]::WriteAllLines($Conf, $lines, (New-Object Text.UTF8Encoding($false)))
Write-Output "sunshine.conf aggiornato (copia: $backup)"

if ($NoRestart) { exit 0 }
$svc = Get-Service -Name SunshineService -ErrorAction SilentlyContinue
if ($svc) { Restart-Service SunshineService; Write-Output 'Sunshine riavviato.' }
else { Write-Output 'Servizio di Sunshine non trovato: riavvia Sunshine a mano.' }
