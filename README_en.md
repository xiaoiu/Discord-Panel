<div align="center">
<img src="./public/discord-symbol.svg" alt="Discord Panel Icon" width="128">

# Discord Volunteer Console

**Discord Message Archiving, Encrypted Volunteer Routing, and Outbound Make Control Console for Volunteer Collaboration Teams**

[![Node.js](https://img.shields.io/badge/Node.js-22%2B%20%7C%20node%3Asqlite-339933?style=flat-square&logo=nodedotjs&logoColor=white)](#quick-start)
[![Security](https://img.shields.io/badge/Crypto-AES--256--GCM%20%2B%20P--256%20ECDH-5865F2?style=flat-square&logo=LetsEncrypt&logoColor=white)](./docs/wiki/Security-and-Access-Control.md)
[![Routing](https://img.shields.io/badge/Roster-.xlsx%20Encrypted%20Routing-7C3AED?style=flat-square)](./docs/wiki/Volunteer-Routing-and-Conflicts.md)
[![Visibility](https://img.shields.io/badge/Repository-Public-1E293B?style=flat-square&logo=github)](#security-boundaries-and-redaction)
[![License](https://img.shields.io/badge/License-GPL--3.0-blue?style=flat-square)](./LICENSE)

[**Wiki Home**](./docs/wiki/Home.md) · [**System Architecture**](./docs/wiki/Architecture-and-Dataflow.md) · [**Encrypted Volunteer Routing**](./docs/wiki/Volunteer-Routing-and-Conflicts.md) · [**Security & Access Control**](./docs/wiki/Security-and-Access-Control.md) · [**Deployment & Operations**](./docs/wiki/Deployment-and-Operations.md)

</div>

---

## Project Overview

**Discord Volunteer Console** is a lightweight, self-hosted, dual-process operations and collaboration platform with zero external database dependencies (powered by Node.js built-in `node:sqlite`). It runs the **Discord Gateway listener bot** and the **Web control console** as decoupled processes, protecting your Bot Token and full webhook URLs from exposure while providing read-only local message archiving, encrypted `.xlsx` volunteer roster imports, automatic interception of cross-manager ownership conflicts, and default-enabled `Dry-run` outbound safety protection.

---

## Core Capabilities

| Module | Core Capabilities | Security & Engineering Details |
| :--- | :--- | :--- |
| **Overview & Safety Mode** | Displays monitored servers, parent channels, threads, and enabled webhook counts in real time | Dry-run blocks Make deliveries and resends by default. Click the account badge five times to change the safety mode. |
| **Volunteer Routing** | Supports `.xlsx` batch imports and single-entry creation of volunteer `UserID -> Manager` mappings | Persisted with `AES-256-GCM` encrypted payloads + `HMAC-SHA256` blind indexes, leaving no plaintext rosters in the database |
| **Conflict Interception & Resolution** | When the same `UserID` appears on multiple managers' rosters, involved managers, their supervising middles, and BOSS can view it; cross-middle conflicts can only be resolved by BOSS | Matching messages automatically **pause Make forwarding**, are retained locally as pending, and await supervisor ownership confirmation |
| **Message History** | Paginated browsing of locally archived messages, receipt statuses, and attachments by server and parent channel / thread | Archives only messages actually received after enabling without backfilling the Discord history API; supports instant keyword filtering |
| **Multi-Target Webhooks** | Configure any number of HTTPS Make webhook targets with independent enable/disable toggles | Permanently masked in the UI after submission; full URLs stay in server-side controlled configuration and never appear in frontend code or logs |
| **Accounts & Audit** | Four-tier hierarchy (BOSS `boss` -> Middle `middle` -> Manager `manager` -> Volunteer; hidden `root` disaster recovery) + dedicated Audit Log page | Authentication uses `PBKDF2 + HMAC` challenge-response with zero plaintext password transmission and tracks the last 5 passwords to prevent reuse |

---

## Routing and receipts

- Under **Volunteer Routing → Pending Conflict Messages**, select individual messages or the whole group. **Assign only** keeps eligible messages under **Assigned, unsent**. **Assign and resend** asks you to confirm the selected messages, manager and one Make destination. Unchecked messages stay pending. Check **Message History** for the result. If delivery is uncertain, check Make before taking further action.
- For a monitored message from a person that mentions the bot and contains text, an unlisted sender can use the only configured webhook if it is valid and enabled. With two or more configured webhooks, including disabled ones, the bot holds the message and notifies BOSS and Root under **Unrouted messages**. A matched route retains its existing dedicated or all-enabled delivery setting.
- Under **Servers & Channels → Bot settings**, BOSS and Root can enable **Debugging mode** for Discord receipts. It defaults to off. When enabled, the bot also replies to people who do not mention it in monitored channels. Make safety mode is independent. Resends do not generate Discord receipts.
- New usernames require 2–64 English letters or digits. The name `root` is reserved. Existing names are unchanged.

Upgrade both processes for these delivery rules to apply. Review any local Bot changes before using `--update-bot` with `upgrade.sh`.

---

## System Architecture and Message Flow

```mermaid
flowchart LR
    subgraph Discord["Discord Platform"]
        DG["Gateway Message Events"]
        DR["English Receipt Reply"]
    end

    subgraph Runtime["Controlled Server Runtime (Node.js 22+)"]
        BOT["Bot Listener Process<br/>bot-index.js"]
        DB_MSG[("received-messages.sqlite<br/>Message Archive + Encrypted Routing Table")]
        DB_ACC[("accounts.sqlite<br/>Challenge Verifiers + Audit Log")]
        WEB["Web Console Server<br/>server.js (:3000)"]
    end

    subgraph Decision["Volunteer Routing Decision"]
        UNIQ["Matched route or single unmatched destination"]
        CONF["Cross-Manager Roster Conflict<br/>Pause Forwarding · Mark Pending"]
    end

    MAKE["Make.com Webhooks<br/>(HTTPS Target Group)"]
    ADMIN["Manager / Middle / BOSS<br/>Web Console Resolution"]

    DG --> BOT
    BOT -->|"Receipts only when debugging"| DR
    BOT <-->|"HMAC Blind-Index Lookup"| DB_MSG
    BOT --> UNIQ
    BOT --> CONF
    UNIQ -->|"Deliver in Live Mode / Log Only in Dry-run"| MAKE
    CONF -->|"Retain Message + Conflict Warning"| DB_MSG
    WEB <--> DB_MSG
    WEB <--> DB_ACC
    ADMIN -->|"Import .xlsx / Confirm Unique Ownership"| WEB
```

---

## Quick Start

### 1. Requirements

- **Operating System**: macOS / Ubuntu 22.04+ / Debian 12+
- **Runtime**: Node.js **22.5+** (Node.js 24 LTS or newer recommended, with built-in `node:sqlite`)

### 2. Server installation and upgrades

Download the workflow-built `Discord-Panel-*.zip` or `Discord-Panel-*.tar.gz` asset from GitHub Releases. Verify it against the matching `SHA256SUMS.txt` before extracting it. Both archives include `deploy.sh`, `upgrade.sh` and `uninstall.sh` at the package root. GitHub's automatic Source code downloads retain the bilingual source.

- **New server** — Use `deploy.sh` as described in the [deployment guide](https://github.com/xiaoiu/Discord-Panel/blob/main/docs/DEPLOY.md).
- **Existing systemd installation** — Back up your installation. From the extracted directory, run `sudo bash upgrade.sh --source . --dry-run`. Review the plan, then repeat without `--dry-run` to apply it. The current updater accepts only `VERSION=1.3.2`.
- **Bot updates** — Both services stop briefly during the upgrade. The default preserves the standalone Bot code. Add `--update-bot` only if you intend to replace it, including local patches. See the [upgrade and recovery guide](https://github.com/xiaoiu/Discord-Panel/blob/main/docs/UPGRADE.md).

Keep the extracted `tools/` directory. Run `bash upgrade.sh --source . --verify-only` from the package root to check files without root privileges. This check exits with an error if verification fails. During an upgrade or dry run, a failed check displays a WARNING and defaults to No. Select Yes and press Enter to proceed. The `--yes` flag cannot dismiss this warning or confirm a permanent uninstall with `--purge`. For unattended fresh installations, use `sudo bash deploy.sh --yes`. All terminal tools support `--help` and `NO_COLOR=1`.

Release archives omit `start-panel.sh`, tests and the documentation directory. The following local instructions apply to a cloned repository.

### 3. Install Dependencies & Start Locally (Cloned Source Only)

```bash
# 1. Install application dependencies (discord.js and exceljs)
npm install

# 2. Start in loopback mode (listens on http://127.0.0.1:3000 by default)
bash start-panel.sh

# 3. Start in LAN dual-stack mode (accessible via LAN IP from phones / tablets)
bash start-panel.sh --lan
```

When starting for the first time and visiting `http://127.0.0.1:3000/setup.html` in a browser, the Setup Wizard guides you through **SQLite database path verification** and **initial BOSS account creation**.

### 4. Common Environment Variables

| Variable | Default (`start-panel.sh`) | Description |
| :--- | :--- | :--- |
| `PANEL_HOST` | `127.0.0.1` (`::` with `--lan`) | HTTP listen address for the control panel |
| `PANEL_PORT` | `3000` | HTTP listen port for the control panel |
| `PANEL_STATE_DIR` | `.venv/panel-state` | Root state directory isolating `private/` (accounts and keys) and `shared/` (configuration and archive database) |
| `PANEL_ROUTING_KEY` | Auto-generated 32-byte key file | Optional externally injected `AES-256-GCM` master key for volunteer routing |

---

## Interface and Experience Design

- **Engineering-First Layout**: Combines a deep indigo-purple gradient brand sidebar, 1Panel-style high signal-to-noise cards, and a Google Material Design 3 adaptive navigation drawer (collapsible Rail on wide screens / Drawer on medium screens / native-feeling bottom tab bar and Bottom Sheet dialogs on mobile).
- **Smooth Theme Switching**: Follows `prefers-color-scheme` automatically by default for dark/light modes; clicking the top-left Discord icon triggers a non-blocking three-stage velvet surface transition with a spring-bounce icon rotation.
- **Windows 10 20H2+ Acrylic Stacked Notifications**: Independent viewport overlay supporting concurrent notification stacking, per-toast countdown timers, pause-on-hover, and swipe-up dismissal on mobile.
- **Language support** — The source checkout supports English and Simplified Chinese. Release archives use English for the interface, system messages and exported templates. Imports still recognize Chinese Excel headers.

---

## Repository Structure

```text
.
├── server.js / bot-index.js                 # Panel and Bot entrypoints
├── start-panel.sh                           # One-command local/LAN isolated startup script (source repo only; excluded from release archives)
├── deploy.sh / uninstall.sh                 # Ubuntu systemd + Nginx deployment and uninstallation scripts
├── upgrade.sh                               # Upgrade an existing systemd installation, preserving the standalone Bot code by default
├── package.json / package-lock.json         # Node dependencies and scripts
├── bot/                                     # Discord message parsing, receipts, conflict interception, and Make forwarding
├── lib/                                     # Encryption, sessions, SQLite storage, and core volunteer routing library
├── routes/                                  # REST API routes
├── public/                                  # Frontend views, styles, and bilingual engine
├── tests/                                   # Access policy, account migration, and security regression tests
├── tools/panel-cli.sh                       # Terminal prompts, progress and warnings
├── tools/reissue-root.js                    # Root disaster-recovery credential reissue tool
└── docs/                                    # Deployment/upgrade guides and engineering wiki
```

---

## Engineering Wiki

For deeper coverage of internal architecture, conflict resolution workflows, and production configuration, read the built-in wiki in the repository:

1. [**Wiki Home & Global Guide**](./docs/wiki/Home.md) — Page route inventory, core concept reference, and directory guide
2. [**System Architecture & Dual-Database Storage Model**](./docs/wiki/Architecture-and-Dataflow.md) — Dual-process coordination, SQLite schemas, and strict CSP rendering pipeline
3. [**Encrypted Volunteer Routing & Conflict Resolution Guide**](./docs/wiki/Volunteer-Routing-and-Conflicts.md) — `.xlsx` import specification, blind-index encrypted storage, cross-manager visibility, and the conflict resolution process
4. [**Security Architecture, Zero-Plaintext Auth & Access Matrix**](./docs/wiki/Security-and-Access-Control.md) — PBKDF2 challenge-response, one-time `root` recovery envelope, and four-tier account permission boundaries
5. [**Deployment, LAN Debugging & Production Operations Manual**](./docs/wiki/Deployment-and-Operations.md) — LAN access, Ubuntu + Nginx + systemd production rollout, data backups, and troubleshooting

---

## Security Boundaries and Redaction

This repository strictly excludes runtime state directories (`.venv/`, `panel-state/`, `private/`, `shared/`), SQLite database files (`*.sqlite*`), auto-generated ECC/AES key files (`*.key`, `*.pem`), and third-party dependencies (`node_modules/`) via `.gitignore`. When deploying on a public production network, always pair the panel with an HTTPS (TLS) reverse proxy such as Nginx or Caddy.

---

## License

This project is licensed under the [GNU General Public License v3.0](./LICENSE).
