# PC Remoto per desktop

La stessa app del telefono, da usare da un altro computer: accendi il PC di casa, vedi se è acceso, avvii e fermi Ollama, ComfyUI, LocalAI, Japonika, MOVIEZ Studio, Immagini locali e le altre app, guardi GPU, FPS e monitor, rispondi ai permessi di Claude, apri il terminale e gestisci gli utenti.

Si apre in una finestra propria (Edge in modalità app, già presente su ogni Windows). Parla con l'agent del PC e con il relay del telefono di casa esattamente come l'app Android, quindi **sul PC di casa non cambia niente**.

## Installare su un altro PC Windows

1. Installa **Tailscale** su questo computer ed entra con lo stesso account del PC di casa (senza Tailscale il PC di casa non si vede da fuori).
2. Scarica `PC-Remoto-desktop.zip` dalla release **desktop-latest** del repository (`Releases` → `PC Remoto per desktop (ultima build)`).
3. Estrai `PC-Remoto.exe` dove vuoi (per esempio sul Desktop) e aprilo con un doppio clic.
   La prima volta Windows può dire «PC protetto da Windows»: **Ulteriori informazioni → Esegui comunque** (l'exe non è firmato).
4. In **Impostazioni** scrivi gli stessi dati del telefono:
   - **Indirizzo del PC**: per esempio `latereyes-pc:7070`;
   - **Relay del telefono di casa** e il suo **token**: servono solo per accendere il PC. Se il relay è in `agent\config.json`, arrivano da soli dopo l'accesso;
   - **Token dell'agent**: solo per il primo accesso di Andrea, quando la password non è ancora stata scelta.
5. Entra con nome e password, come sul telefono. Gli utenti normali vedono solo Accendi e le loro app.

Si apre anche una finestrella nera: è il motore di PC Remoto. Si chiude da sola qualche minuto dopo che hai chiuso la finestra dell'app (o chiudila tu). Riaprendo l'exe mentre è già aperto si apre solo un'altra finestra.

Impostazioni e accesso restano in `%APPDATA%\PC Remoto\impostazioni.json`, su questo computer e solo per il tuo utente di Windows.

## Senza l'exe

Con Node.js 22 installato basta la cartella `desktop/` del repository: doppio clic su `avvia.bat` (oppure `node pc-remoto.cjs`). Va anche su Linux e Mac (`node pc-remoto.cjs`).

Opzioni: `--porta=7272` se la 7171 è occupata, `--senza-finestra` per non aprire la finestra (poi apri `http://127.0.0.1:7171` nel browser).

## Cosa c'è rispetto al telefono

| Telefono | Desktop |
|---|---|
| Accendi, Accendi per giocare, modalità gioco, Spegni/Riavvia/Sospendi, Schermo del PC | uguale |
| Motori AI e app: Avvia, Ferma, Apri, Log | uguale |
| GPU e modelli, Libera VRAM, modalità gioco con FPS, monitor | uguale, su due colonne |
| Permessi di Claude con le notifiche | nella pagina (senza notifiche di Windows) |
| Avvia Claude, Apri Claude | «Apri Claude» apre claude.ai/code nel browser |
| Apri SSH | «Copia comando SSH»: incollalo nel Terminale di Windows (serve la chiave di questo PC in `boot\installa-ssh.ps1`) |
| Comandi rapidi, Utenti, Impostazioni | uguali |

Il terminale, Claude e i permessi funzionano solo attraverso Tailscale, come dal telefono.

## Come funziona

`pc-remoto.cjs` è un piccolo server su `127.0.0.1:7171` (solo questo computer) che serve la pagina di `public/` e gira le richieste all'agent (`/api/...`, aggiungendo il token di sessione) e al relay (`POST /wake`). Così l'agent e il relay non hanno bisogno di cambiare, e i token non stanno nel browser. Il server risponde solo alla sua pagina (intestazione `x-pc-remoto` e host `127.0.0.1`), non ad altri siti aperti nel browser.

`PC-Remoto.exe` è Node.js con dentro `pc-remoto.cjs` e la pagina (Single Executable Application): lo compila `.github/workflows/desktop.yml` su Windows e lo pubblica nella release `desktop-latest` a ogni push.

Prove: `npm test` (server locale contro un agent e un relay finti).
