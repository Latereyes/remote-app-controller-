<#
  Accende la TV via rete (Wake-on-LAN) se la scheda video non la vede collegata, e aspetta che compaia.

  Perché: con la LG spenta la GPU non ha nessun monitor vero e anche con lo schermo virtuale acceso
  Moonlight non si collega; basta che la TV sia accesa (anche su un altro ingresso) e lo stream parte
  (prova dell'utente, 2026-11-22). Durante lo stream Sunshine usa comunque lo schermo virtuale
  (ensure_only_display), quindi la TV accesa non mostra niente di Moonlight.

  Sulla TV deve essere attivo «Accendi tramite Wi-Fi» / «Accensione con dispositivo mobile»
  (Impostazioni > Generale > Dispositivi, il nome cambia con la versione di webOS).

  Lo lanciano: il countdown all'accensione e Sunshine prima di ogni stream (global_prep_cmd, vedi README).
  In boot.json: "tvMac" (obbligatorio), "tvBroadcast" (192.168.1.255), "tvWaitSeconds" (25).

  -Test  manda il pacchetto anche se la TV risulta già collegata
  Codice di uscita: 0 TV collegata, 2 TV non comparsa in tempo, 1 manca tvMac o errore.
  Esce sempre in fretta se la TV è già collegata, così non rallenta l'avvio dello stream.
#>
param([switch]$Test)

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$cfg = @{ tvMac = ''; tvBroadcast = '192.168.1.255'; tvWaitSeconds = 25 }
$cfgPath = Join-Path $here 'boot.json'
if (Test-Path $cfgPath) {
  (Get-Content $cfgPath -Raw | ConvertFrom-Json).psobject.Properties | ForEach-Object { $cfg[$_.Name] = $_.Value }
}

$logFile = Join-Path $here 'boot.log'
function Write-Log([string]$msg) {
  Write-Output $msg
  $line = '{0} [tv] {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg
  try { Add-Content -Path $logFile -Value $line -Encoding UTF8 } catch {}
}

# Un monitor vero collegato alla scheda video (acceso o no in Windows): la riga di schermo-pc.ps1 -Elenco
# è «LG TV [vero, spento]» se c'è, «... [vero, spento, non collegato]» se la TV è spenta
$ps = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
function Test-TvConnected {
  $out = & $ps -NoProfile -ExecutionPolicy Bypass -File (Join-Path $here 'schermo-pc.ps1') -Elenco 2>$null
  return [bool]($out | Where-Object { $_ -match '\[vero' -and $_ -notmatch 'non collegato' })
}

function Send-MagicPacket([string]$mac, [string]$broadcast) {
  $hex = $mac -replace '[^0-9a-fA-F]', ''
  if ($hex.Length -ne 12) { throw "MAC non valido: $mac" }
  $macBytes = [byte[]]@(0..5 | ForEach-Object { [Convert]::ToByte($hex.Substring($_ * 2, 2), 16) })
  $packet = [byte[]](@(0xFF) * 6 + ($macBytes * 16))
  $udp = New-Object Net.Sockets.UdpClient
  try {
    $udp.EnableBroadcast = $true
    for ($i = 0; $i -lt 3; $i++) {
      foreach ($port in 9, 7) { [void]$udp.Send($packet, $packet.Length, $broadcast, $port) }
      Start-Sleep -Milliseconds 100
    }
  } finally { $udp.Close() }
}

if (-not $cfg.tvMac) { Write-Output 'tvMac non impostato in boot.json: non accendo la TV'; exit 1 }
if (-not $Test -and (Test-TvConnected)) { Write-Output 'TV già collegata'; exit 0 }

try {
  Send-MagicPacket $cfg.tvMac $cfg.tvBroadcast
} catch {
  Write-Log "Accensione della TV non riuscita: $($_.Exception.Message)"
  exit 1
}
Write-Log "TV non collegata: accendo la TV via rete ($($cfg.tvMac))"

$deadline = (Get-Date).AddSeconds([int]$cfg.tvWaitSeconds)
$resent = $false
while ((Get-Date) -lt $deadline) {
  Start-Sleep -Seconds 2
  if (Test-TvConnected) {
    Start-Sleep -Seconds 2   # la scheda video legge l'EDID e Windows sistema gli schermi
    Write-Log 'TV accesa e collegata'
    exit 0
  }
  # La TV appena spenta a volte ignora il primo pacchetto: lo rimando una volta a metà attesa
  if (-not $resent -and (Get-Date) -gt $deadline.AddSeconds(-[int]$cfg.tvWaitSeconds / 2)) {
    try { Send-MagicPacket $cfg.tvMac $cfg.tvBroadcast } catch {}
    $resent = $true
  }
}
Write-Log "La TV non risponde dopo $($cfg.tvWaitSeconds) s: controlla «Accendi tramite Wi-Fi» sulla TV"
exit 2
