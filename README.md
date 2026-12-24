# Remote app controller

Accendere e gestire da fuori casa il PC con la GPU: un telefono vecchio in casa lo sveglia con Wake-on-LAN, il PC passa in modalità server se nessuno lo usa, e un'app Android avvia e ferma Ollama, ComfyUI, LocalAI, Japonika, MOVIEZ Studio e Immagini locali. Tutto passa da una VPN privata (Tailscale), senza porte aperte sul router.

| Cartella | Cosa fa | Stato |
|---|---|---|
| `agent/` | servizio sul PC: API con token per avviare, fermare e controllare le app | ✅ prima versione |
| `boot/` | countdown di 30 s all'accensione e passaggio in modalità server | ✅ prima versione |
| `relay/` | relay Wake-on-LAN sul telefono vecchio (Termux) | ✅ prima versione |
| `android/` | app di gestione (Kotlin + Compose) | ✅ prima versione |
| `desktop/` | la stessa app per un altro PC Windows (`PC-Remoto.exe`, release `desktop-latest`) | ✅ prima versione |

## Agent

Richiede Node.js 22 (lo stesso di LocalAI), nessuna dipendenza da installare.

```bat
cd agent
avvia-agent.bat
```

Al primo avvio crea `agent/config.json` dall'esempio e stampa il **token** da inserire nell'app. In `config.json` vanno controllati i percorsi delle app:

| App | Comando | Cartella (da verificare) |
|---|---|---|
| Ollama | `ollama serve` (se è già accesa dalla tray, viene solo rilevata) | — |
| ComfyUI | `venv\Scripts\python.exe main.py` + argomenti di Stability Matrix | `C:\AI\StabilityMatrix\Packages\ComfyUI` |
| LocalAI | `start.bat` | `C:\AI\LocalAI` |
| Japonika | `node server.mjs` (porta 8765, dal telefono via `tailscale serve` sulla 8445) | `C:\AI\JAPONIKA\app` |
| MOVIEZ Studio | `python -m studio.server` col Python del venv di ComfyUI (solo libreria standard; porta 8890, ascolta su 127.0.0.1 e sull'IP Tailscale del PC) | `C:\AI\MOVIEZ` |
| Immagini locali | `python app.py` col Python del venv di ComfyUI (porta 8891, ascolta su 127.0.0.1 e sull'IP Tailscale del PC) | `C:\AI\IMMAGINI LOCALI` |

`kind` divide le app in due gruppi nell'app Android: `engine` (Ollama e ComfyUI, i motori che si dividono la GPU) e `app` (il resto). Se manca, Ollama e ComfyUI sono motori e le altre app.

Ogni app ha un URL `health`: se risponde, l'app è considerata accesa (anche se l'ha avviata qualcun altro). `requires` avvia prima le dipendenze (LocalAI, MOVIEZ Studio e Immagini locali accendono Ollama e ComfyUI). `stop.url` è la chiusura gentile; se manca o non basta, l'agent chiude il processo con tutti i figli.

### Utenti e accesso

Nell'app si entra con nome e password. **Andrea** è l'amministratore: vede tutto (GPU, RAM, log, alimentazione), crea gli altri utenti e sceglie per ognuno quali app può avviare. Gli altri utenti vedono solo se il PC è acceso, il pulsante per accenderlo e le app abilitate (Avvia, Apri), senza dati tecnici.

- Al primo avvio Andrea non ha password: l'app la chiede ("Primo accesso") insieme al token di `config.json`, che sul telefono di Andrea è già salvato. La password si può impostare anche dal PC stesso (`POST /api/auth/setup` da 127.0.0.1).
- Utenti e sessioni stanno in `agent/users.json` (fuori da git): password solo come hash scrypt, sessioni solo come hash del token. Una sessione dura 180 giorni; cambiare la password di un utente lo fa uscire.
- Il token di `config.json` vale ancora come amministratore: lo usano il countdown all'accensione e gli script sul PC.
- Facoltativo: `"relay": { "url": "http://telefono-casa:8765", "token": "..." }` in `config.json`. Dopo l'accesso l'app lo riceve e lo salva, così sui telefoni degli altri basta inserire l'indirizzo del PC.

### API

Le rotte vogliono `Authorization: Bearer <token>`: il token di sessione dato da `/api/auth/login` oppure il token di `config.json`. Le rotte con 👤 vanno anche agli utenti normali (solo per le app abilitate, e senza dati tecnici: id, nome, stato, link); tutte le altre sono dell'amministratore (403 per gli altri). Dopo 10 token o password sbagliati in un minuto lo stesso indirizzo riceve 429.

| Rotta | |
|---|---|
| `GET /api/health` | l'agent è acceso (senza token) |
| `GET /api/auth/status` | `{ setup: true }` se Andrea deve ancora scegliere la password (senza token) |
| `POST /api/auth/setup` | `{ password }` con il token di `config.json` (o dal PC stesso): password di Andrea, risponde `{ token, user }` |
| `POST /api/auth/login` | `{ name, password }` → `{ token, user }` (senza token) |
| `POST /api/auth/logout` 👤 | chiude la sessione |
| `GET /api/me` 👤 | `{ name, role, apps, relay }` |
| `GET /api/users` · `POST /api/users` | elenco; nuovo utente `{ name, password, apps: ["localai", ...] }` |
| `POST /api/users/:nome` · `DELETE` | cambia `apps` e/o `password`; elimina |
| `GET /api/apps` 👤 | stato di tutte le app: `stopped`, `starting`, `running`, `stopping`; per l'amministratore in fondo c'è anche il motore della voce (`id: "voce"`, `virtual: true`, `detail`: chi la usa), che non si avvia né si ferma |
| `GET /api/apps/:id` 👤 | stato di un'app |
| `POST /api/apps/:id/start` 👤 | avvio in background (risponde subito); con `?wait=1` aspetta che sia pronta |
| `POST /api/apps/:id/stop` | chiusura gentile, poi forzata |
| `GET /api/apps/:id/logs?lines=200` | ultime righe di output (solo app avviate dall'agent) |
| `GET /api/system` | PC, RAM, GPU (`nvidia-smi`) e modelli caricati in Ollama |
| `GET /api/gpu` | arbitro della GPU: chi la sta usando (app, lavoro), cosa c'è in coda, motore caricato |
| `POST /api/gpu/free` | al suo turno scarica i modelli di Ollama e libera la VRAM di ComfyUI |
| `POST /api/gpu/acquire` | chiede la GPU: `{ who: "ollama"\|"comfy"\|"tts"\|"none", app, label, priority: "high"\|"normal"\|"low", unloadUrl }`, poi `{ ticket }` finché non risponde `granted`. Con `who: "tts"` e `unloadUrl` (solo `http://127.0.0.1…`) l'app tiene la voce in memoria accanto a Gemma: l'agent ci manda un `POST` per farla scaricare quando arriva ComfyUI, LocalAI (`gpu.voiceExclusive` in config.json) o la voce di un'altra app. Se la VRAM libera è meno di `gpu.ttsNeedMiB` (4608) si scarica Ollama |
| `POST /api/gpu/leases/:id/renew` · `release` | rinnova (entro 60 s) o restituisce il permesso; `release` su un biglietto in coda vi rinuncia |
| `POST /api/gpu/voice/unloaded` | `{ app }`: l'app ha scaricato da sola il modello della voce (dopo un po' che non lo usava) |
| `POST /api/mode/game` | «per giocare»: scrive `boot/game.txt` (il countdown resta in modalità Xbox); se il PC è già in modalità server chiude le `serverApps` e passa a Xbox |
| `POST /api/system/shutdown` · `restart` · `sleep` | alimentazione (parte dopo 1,5 s) |
| `POST /api/system/display` | riporta l'immagine sul monitor del PC e spegne lo schermo virtuale di Moonlight → `{ ok, message }` (409 se non c'è un monitor vero collegato) |
| `GET /api/displays` | schermi (MultiMonitorTool): acceso, principale, virtuale, risoluzione, e quale sta guardando Moonlight (log e `sunshine.conf` di Sunshine) |
| `GET /api/gaming` | per giocare: GPU dettagliata (`nvidia-smi`: carico, °C, watt, frequenze, ventole, VRAM, encoder, freni), CPU, RAM, gioco Steam aperto, stream di Moonlight |
| `GET /api/ssh` | server SSH del PC (`boot/installa-ssh.ps1`): installato, acceso, utente e porta, per il tasto «Apri SSH» |
| `POST /api/terminal` · `GET /api/terminal/:id?since=&wait=` · `POST …/input` · `DELETE` | 🔒 terminale PowerShell sul PC (si chiude dopo 15 min senza uso) |
| `GET /api/claude` · `POST /api/claude/start` · `stop` | 🔒 apre l'app desktop Claude sul PC (attività pianificata `claude.appTask`, di base `ApriClaude`); con `claude.mode: "code"` invece Claude Code con il controllo remoto in una finestra |
| `GET /api/approvals` · `POST /api/approvals/:id/decide` | 🔒 richieste di permesso in attesa; `{ allow: true\|false }` |
| `POST /api/approvals/ask` · `GET /api/approvals/:id/wait` | solo dal PC: le usano l'hook di Claude (`agent/claude/permesso.js`) e `agent/claude/chiedi-permesso.ps1` |

🔒 = solo amministratore **e** solo da Tailscale (`trustedNets`, di base 100.64.0.0/10) o dal PC stesso. Prova sul PC: `docs/prova-monitor-terminale-claude-gioco.md`.

Nota: `sleep` usa `SetSuspendState`, che iberna se l'ibernazione è attiva (`powercfg /h off` per avere la sospensione vera).

### Arbitro della GPU

Ollama e ComfyUI non stanno insieme nei 16 GB della scheda, e LocalAI li usa entrambi. L'agent fa da arbitro unico: ogni lavoro delle app chiede il permesso, ne lavora **uno alla volta**, e quando tocca all'altro motore l'agent scarica i modelli di Ollama o svuota ComfyUI (solo quando serve: due immagini di fila non ricaricano niente). Chi aspetta sa solo il suo posto in coda, non quale app sta usando la GPU né per cosa: LocalAI mostra "GPU occupata, attendere...". In coda passa prima la priorità (`high` la chat, `normal` le generazioni, `low` i lavori in sottofondo), poi l'ordine di arrivo. Un lavoro già partito non viene interrotto.

Le rotte `/api/gpu*` funzionano anche **senza token, ma solo dal PC stesso** (127.0.0.1): LocalAI e le altre app non vanno configurati. Un'app che si blocca perde il permesso dopo 60 s senza rinnovi; se l'agent è spento, le app tornano al loro arbitro interno. `/api/system` include lo stato dell'arbitro in `arbiter`.

### Test

```bash
cd agent && npm test
```

I test girano su Linux e Windows in GitHub Actions, con un'app finta al posto di quelle vere.

## App Android

L'APK si compila in GitHub Actions a ogni modifica di `android/` e finisce nella release **android-latest** (pagina *Releases* della repository): dal telefono si scarica `PC-Remoto.apk` e si installa consentendo le fonti sconosciute. Gli aggiornamenti si installano sopra la versione precedente, perché ogni build è firmata con la stessa chiave (`android/app/signing.keystore`, chiave per uso personale, non da Play Store).

Si entra con nome e password (vedi *Utenti e accesso*). Gli utenti normali vedono solo lo stato del PC, il pulsante **Accendi il PC** e le app abilitate da Andrea, con **Avvia** e **Apri**. Andrea, come amministratore, ha in più il pannello GPU, i log, l'alimentazione e la schermata **Utenti** (icona della persona) per creare gli accessi e scegliere le app di ognuno.

Cosa fa (per l'amministratore):
- mostra se il PC è acceso, spento o in accensione, e lo accende tramite il relay del telefono di casa (`POST /wake`);
- **Accendi per giocare (Steam Deck)**: accende il PC come sopra, e appena l'agent risponde gli chiede di restare in modalità Xbox (`POST /api/mode/game`), così Ollama e ComfyUI non partono e si gioca da Moonlight. Se il PC è già acceso in modalità server, **Passa a modalità gioco** chiude le app del countdown (`serverApps`) e torna in modalità Xbox;
- elenca in due gruppi i **motori AI** (Ollama e ComfyUI, schede blu) e le **app** (LocalAI, Japonika, MOVIEZ Studio, Immagini locali, ognuna col suo colore) con il loro stato, le avvia e le ferma, mostra i log e le apre nel browser;
- nel pannello **Modalità gioco** mostra gli **FPS** del gioco (media, 1% low, tempo per frame) misurati con PresentMon: va installato una volta con `boot\installa-presentmon.ps1` (vedi `docs/prova-fps-app-japonika.md`);
- mostra VRAM, carico e temperatura della GPU e i modelli Ollama in memoria, con il pulsante "Libera VRAM";
- spegne, riavvia o sospende il PC (con conferma).
- **Schermo del PC**: riporta l'immagine sul monitor quando è rimasta sullo schermo virtuale di Moonlight.

Al primo avvio chiede l'indirizzo dell'agent (es. `pc-casa:7070` con Tailscale) e, se il PC non lo fornisce, indirizzo e token del relay; poi nome e password. Lo stato si aggiorna ogni 5 secondi solo mentre l'app è aperta.

## Relay Wake-on-LAN (telefono vecchio)

Il pacchetto Wake-on-LAN è broadcast e non attraversa la VPN: lo manda il telefono vecchio, che sta in casa sulla stessa rete del PC. Serve Python su Termux, nessuna libreria esterna.

1. Installa **Termux** e **Termux:Boot** da F-Droid (non dal Play Store) e **Tailscale**; apri Termux:Boot una volta.
2. In Termux:
   ```sh
   pkg install -y python git
   git clone -b claude/project-thread-gwlfoj https://github.com/Latereyes/remote-app-controller- ~/remote-app-controller
   cd ~/remote-app-controller/relay && python wol_relay.py
   ```
   Il primo avvio crea `relay.json` e stampa il **token** per l'app. Ferma con Ctrl+C.
3. In `relay.json` imposta `mac` (MAC della scheda di rete cablata del PC), `broadcast` (es. `192.168.1.255`) e `pc_host` (IP del PC in casa). Facoltativo `tv_mac` (MAC della TV, per la LG `F0:86:20:6D:E6:16`): la TV si accende insieme al PC, vedi [TV accesa per Moonlight](#tv-accesa-per-moonlight).
4. Avvio automatico: `mkdir -p ~/.termux/boot && cp start-relay.sh ~/.termux/boot/`, poi riavvia il telefono.
5. Nelle impostazioni Android togli Termux e Tailscale dall'ottimizzazione della batteria e tieni il telefono in carica.

| Rotta | |
|---|---|
| `GET /health` | il relay è acceso (senza token) |
| `POST /wake` | manda il magic packet (3 volte, porte 9 e 7) |
| `GET /status` | il PC risponde sulla porta dell'agent? |

Test: `cd relay && python3 -m unittest -v`.

## Countdown e modalità server (`boot/`)

All'accesso automatico (modalità Xbox) compare in alto una finestra con un countdown di 30 secondi. Mouse, tastiera o controller Xbox lo interrompono e il PC resta in modalità Xbox. Se nessuno tocca niente, il PC passa in modalità server: si assicura che l'agent sia acceso e avvia le app in `serverApps` (di base Ollama e ComfyUI). La modalità scelta finisce in `boot/mode.txt`, e l'app la mostra.

Impostazioni in `boot/boot.json`: `seconds`, `serverApps`, `agentAlways` (se `true` l'agent parte a ogni accesso, così il PC si controlla anche in modalità Xbox), `schermoFisico` e `tastoSchermo` (vedi sotto).

Con la TV spenta all'accesso non c'è nessuno schermo attivo e Sunshine non può trasmettere (Moonlight dà 503): il countdown lancia `boot/schermo-virtuale.ps1`, che in quel caso accende lo schermo virtuale (Virtual Display Driver, monitor `MTT1337`) con MultiMonitorTool e lo rende principale. Con la TV accesa non fa niente. Impostazioni in `boot.json`: `multiMonitorTool` (di base `C:\tools\MultiMonitorTool.exe`), `virtualDisplay`, `virtualDisplayHwId`.

### TV accesa per Moonlight

Lo schermo virtuale da solo non basta: con la LG spenta la scheda video non vede nessun monitor vero e Moonlight non si collega, mentre con la TV accesa (anche su un altro ingresso, senza scegliere l'HDMI del PC) lo stream parte (prova 2026-11-22). Durante lo stream Sunshine usa comunque lo schermo virtuale, quindi sulla TV non compare niente. `boot/accendi-tv.ps1` accende la TV con Wake-on-LAN se la scheda video non la vede collegata e aspetta fino a `tvWaitSeconds` (25) che compaia; se è già collegata esce subito. Parte:

- **all'accensione**, dal countdown, prima di `schermo-virtuale.ps1` (`"tvAllAccensione": false` in `boot.json` per non farlo);
- **prima di ogni stream**, come comando di preparazione di Sunshine: una volta sola, da PowerShell amministratore, `powershell -ExecutionPolicy Bypass -File C:\AI\remote-app-controller\boot\installa-tv-sunshine.ps1` (aggiunge la voce a `global_prep_cmd` in `sunshine.conf` con una copia di sicurezza e riavvia Sunshine; `-Uninstall` la toglie);
- **dal relay**, insieme al PC, se in `relay.json` c'è `tv_mac`.

In `boot.json`: `tvMac`, `tvBroadcast` (`192.168.1.255`), `tvWaitSeconds`. Sulla TV va attivato **Accendi tramite Wi-Fi** (o *Accensione con dispositivo mobile*, in *Impostazioni → Generale → Dispositivi*; il nome cambia con la versione di webOS). Prova a TV spenta: `powershell -ExecutionPolicy Bypass -File boot\accendi-tv.ps1`; le righe `[tv]` finiscono in `boot/boot.log`. Se la TV non risponde, l'alternativa senza TV è un dummy plug HDMI (emulatore EDID) nella scheda video.

Conta come uso anche **Accendi per giocare** dall'app: l'agent (che parte all'accesso con `agentAlways`) scrive `boot/game.txt` e il countdown, se il file è più recente dell'ultima accensione, resta in modalità Xbox.

Con Sunshine installato conta come uso anche una connessione da Moonlight. Dopo un Wake-on-LAN la Deck vede il PC solo quando Sunshine ha finito di avviarsi (circa 30 s dopo l'accesso), quindi il countdown aspetta Sunshine e scade non prima di `sunshineGraceSeconds` (45) secondi da quando è pronto. Se Sunshine non è pronto entro `sunshineWaitMax` (120) secondi, il countdown riparte senza aspettarlo. Il log letto è `sunshineLog`. In modalità server si arriva quindi circa 75 s dopo l'accesso invece di 30.

Installazione (PowerShell nella cartella `boot`):

```powershell
powershell -ExecutionPolicy Bypass -File install.ps1            # registra le attività all'accesso
powershell -ExecutionPolicy Bypass -File countdown.ps1 -Seconds 10 -Force   # prova subito
powershell -ExecutionPolicy Bypass -File install.ps1 -Uninstall # rimuove tutto
```

Il registro è in `boot/boot.log`, quello dell'agent in `agent/agent.log`.

In modalità Xbox le attività "all'accesso" possono non partire. In quel caso basta richiamare `boot\avvia-tutto.bat` da uno script che parte con la modalità Xbox, per esempio aggiungendo `call "C:\AI\remote-app-controller\boot\avvia-tutto.bat"`. Si può chiamare più volte: il countdown decide una sola volta per accensione (`countdown.ps1 -Force` per riprovarlo a mano).

### Monitor nero dopo Moonlight (`schermo-pc.ps1`)

Per lo streaming con Moonlight Windows usa uno schermo virtuale (Virtual Display Driver, SudoVDA di Apollo, Parsec VDD...). Se lo streaming finisce senza che Sunshine lo spenga (Moonlight chiuso senza *Esci*, connessione caduta, PC spento a metà), Windows resta solo sullo schermo virtuale, anche dopo il riavvio, e il monitor vero rimane nero.

`boot\schermo-pc.ps1` accende tutti i monitor veri collegati e spegne quelli virtuali, come farebbe Win+P, senza permessi di amministratore e senza disinstallare niente. Parte da solo:

- **all'accensione**, prima del countdown (`"schermoFisico": false` in `boot.json` per non farlo);
- con **Ctrl+Alt+S**, anche a monitor nero: `install.ps1` crea il collegamento *Schermo del PC* nel menu Start con quella scorciatoia (`tastoSchermo` in `boot.json`; rilancia `install.ps1` dopo averla cambiata);
- dall'app sul telefono, pulsante **Schermo del PC** (solo amministratore, con l'agent acceso);
- **da solo, con l'agent acceso**: ogni 20 s, se nessuno è collegato con Moonlight, l'agent controlla gli schermi (MultiMonitorTool). Se la TV è accesa insieme allo schermo virtuale, lascia solo la TV. Succede quando il PC si è avviato a TV spenta e `schermo-virtuale.ps1` ha reso principale lo schermo virtuale, e poi la TV è stata accesa: senza questo controllo restava nera. Se invece non c'è nessuno schermo acceso (TV spenta), riaccende lo schermo virtuale, così Moonlight si collega. Agisce solo se la situazione si ripete per due controlli di fila e mai durante lo stream (`agent/src/screenwatch.js`).

Lo schermo virtuale si riconosce dalla scheda video "finta" (non PCI/USB) o dal nome; per vedere cosa trova senza cambiare niente:

```powershell
powershell -ExecutionPolicy Bypass -File schermo-pc.ps1 -Elenco
```

**Da ssh** lo script da solo non basta: la sessione ssh non ha lo schermo del PC. `schermo-da-ssh.ps1` lo esegue nella sessione di chi ha fatto l'accesso al PC (deve essere lo stesso utente dell'ssh) e stampa il risultato:

```bat
cd C:\AI\remote-app-controller
powershell -ExecutionPolicy Bypass -File boot\schermo-da-ssh.ps1 -Elenco
powershell -ExecutionPolicy Bypass -File boot\schermo-da-ssh.ps1
```

Se non c'è un monitor vero collegato (o è spento e Windows non lo vede) non cambia niente. Se il cambio diretto non riesce, mette gli schermi in *Duplica*, così il monitor mostra comunque l'immagine. Il registro è in `boot/boot.log`.

Consigliato anche in Sunshine (*Applicazioni* → *Desktop* → *Comandi*): come comando di **annullamento** `powershell -ExecutionPolicy Bypass -File C:\AI\remote-app-controller\boot\schermo-pc.ps1`, così il monitor torna acceso appena si esce dalla sessione con *Esci* in Moonlight. Se Sunshine accende lo schermo virtuale con un comando di preparazione, lo streaming continua a funzionare come prima; se invece contava sul fatto che Windows restasse sullo schermo virtuale, dopo questa modifica lo streaming mostra il monitor vero.
