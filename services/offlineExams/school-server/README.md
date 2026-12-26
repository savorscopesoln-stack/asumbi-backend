# Doravo central school LAN exam server

One computer runs this Node.js server. Students open its LAN address in a browser; the operator downloads papers while internet is available, disconnects internet for the sitting, and pushes results back when connected. The student pages, fonts, face-detector script/models and drawing tools are bundled locally. No npm install, SQL Server or cloud connection is needed to run an exam after papers are downloaded.

## Windows — recommended for schools

1. Sign in to Doravo with the school admin account. Open **E-Assessments → Local Sync** and select **Download configured Windows EXE**. It is generated for that school only; do not share it with another school. The file contains the school’s sync credential.
2. Save the **initial operator password** shown after download. On the computer that will stay powered during exams, double-click the downloaded `.exe`. It embeds Node.js; no separate kit, Node installation, cloud URL, tenant key or sync token entry is needed. Windows 10/11 x64 is required. Keep the console open while exams are running.
3. The console opens `https://127.0.0.1:8443/operator`; it also prints detected LAN IPs. Reserve a stable LAN IP for that computer. In the invigilator console, select **Pull assigned papers** (or enter an assessment ID or whole-exam code). All assessments for the school, including future papers, are available to this executable.
4. Check for missing images before disconnecting. Students open `https://<school-server-ip>:8443` and choose a paper. They use their assessment number and exam password. The operator may start/stop a paper locally and can unlock a device, add time, submit saved answers or inspect evidence.
5. Keep the computer and school LAN connected during the sitting; students and the central server do not need internet after paper download. Reconnect the school computer to internet and press **Push results now**. Automatic push is enabled by default and runs once a minute. Keep the data directory until the cloud acknowledges all submissions and evidence.
6. If the executable is lost or its token must be rotated, choose **Download replacement EXE** for the registered device in the same admin account. The old executable stops syncing. Local data is kept when the replacement runs under the same Windows user. Existing operator passwords are preserved unless explicitly reset.

The Windows executable defaults to `%LOCALAPPDATA%\Doravo\SchoolServer\<tenant>\data`. It refuses another school’s packages, backups and sync credentials. The generic platform template is not for schools and will refuse to run without a signed school configuration.

## Developer/source mode (not required for schools)

Install **Node.js 18 or newer**; run `node server.js` (or `start.cmd`/`start.sh`). The generic source mode can use a manually registered scoped device through the existing Local Sync interface, with cloud URL, tenant key and token. This is for development or legacy integrations; schools should use the admin-downloaded EXE. If no operator password is set, a random initial password is printed once; save it and change it from the console.

## HTTPS / certificates

HTTPS is enabled by default. The first run generates a school CA and a server certificate with detected IPv4 addresses. Use the actual LAN IP printed at startup, not `localhost`, from student computers. Install `school-ca.crt` on student machines if they show a certificate warning. The operator page has a Windows installer and the CA download. On macOS, import the CA into the login keychain and trust it for TLS. If the computer’s IP changes, stop the server, retain `school-ca.crt`/`school-ca.key`, delete only `server.crt` and `server.key`, and restart. Alternatively, set `SCHOOL_TLS_IPS`/`SCHOOL_TLS_DNS` before the first run, or provide your own certificate via `SCHOOL_TLS_CERT` and `SCHOOL_TLS_KEY`.

Do not use `SCHOOL_HTTP=1` for an exam: camera/screen APIs and secure cookies need HTTPS. It is only for local testing on `127.0.0.1`.

## Data, backups and recovery

- `data/master.key` (or the Windows path above): the AES-256-GCM key. Back it up separately and restrict access. Without it, papers, sessions, evidence and encrypted backups cannot be recovered.
- `data/state.enc`, `data/papers/`, `data/sessions/`, `data/evidence/`: encrypted local data. Do not delete these during an exam or before cloud sync is acknowledged.
- **Backup** in the operator console downloads an encrypted `.doravo` file. It does not contain the master key. Keep both securely and separately. Restore requires the matching key; a backup with a different key is rejected.
- **Export results** is a readable JSON export for the operator. It can contain student answers and evidence; treat it as confidential.
- `SCHOOL_ADMIN_PASSWORD` initializes the operator password; changing it in the console persists. Set `SCHOOL_RESET_ADMIN_PASSWORD=1` only if you intentionally want to reset it from the environment on restart.
- For disaster recovery, stop the server, restore the data directory (or use the encrypted backup with the matching `master.key`), then restart. Do not run two copies against the same data directory.

## Security and limitations

The server enforces paper-scoped sign-in, assessment-number roster, exam password, active/closed windows, desktop-only and SEB settings, one device per six-character token, three-strike locks and a paper-wide timer. The invigilator can reset a locked device; that rotates the token. The public paper never includes the exam password, correct answers, marking guide or raw SEB keys. Camera, screen-sharing, fullscreen and violation switches follow the cloud paper; unknown values default on. SEB disables screen-sharing, as in the online exam. Camera failure is only optional when the paper does not require a camera. A browser cannot prove a physical person, detect a second physical device or guarantee gaze; keep an invigilator present. Use a matching SEB key when `require_seb` is on; without one, only a basic User-Agent check is possible.

## Configuration

The optional `.env.example` lists supported environment variables. Copy it to `.env` beside `server.js` if desired; the launcher reads it. Environment variables already set by the OS take precedence. The operator page can save cloud connection details without a `.env` file. Cloud API URLs must use HTTPS. The server binds to `0.0.0.0` by default; restrict access at the school router/firewall to the exam LAN.

## Windows template and platform configuration

`windows/Doravo-School-Server-template.exe` is the generic Windows x64 PE. The backend streams it and appends an Ed25519-signed, school-specific configuration. The matching platform private key must be stored in `LAN_SIGNING_PRIVATE_KEY` or `LAN_SIGNING_PRIVATE_KEY_FILE`; never commit it or send it to schools. Set `LAN_PUBLIC_API_URL` to the public HTTPS API ending in `/api`. The template path may optionally be overridden with `LAN_EXE_PATH`.

To rebuild the template, use Go 1.24+ and Python 3: `python launcher/build.py --cache /path/to/cache`. It verifies the official Node Windows binary against its pinned SHA-256, creates the embedded runtime/assets, runs Go tests and produces the PE. The output is not a personalized executable. The executable has Ed25519 school-binding verification but is not Authenticode code-signed; if Windows SmartScreen warns, verify the file with your platform administrator. A trusted Authenticode certificate, if available, must sign each personalized output, not only the generic template.

## Tests

From this folder: `npm test` (no install required). The tests use Node’s built-in test runner and temporary data directories. The deployment archive also includes cloud mock tests and a Chromium browser smoke test.
