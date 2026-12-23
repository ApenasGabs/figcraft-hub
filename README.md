# FigCraft Hub

Self-hosted team workspace hub (**authentication, teams, projects & RBAC**) built on top of the official **[FigCraft](https://github.com/storytold/figcraft)** WebAssembly editor and `figcraft-server` — without forking FigCraft's Rust codebase.

## Features

- **Accounts & Sessions:** email/password registration & login with bcrypt hashing and HTTP-only session cookies. First registered user becomes the initial superadmin with a starter team.
- **Teams & Role-Based Access Control (RBAC):** create multiple isolated teams, invite members via expiring invite links (optionally locked to an email), and manage roles:
  - `owner` / `admin` / `editor` → live **edit** access in FigCraft
  - `commenter` → live **comment** access in FigCraft
  - `viewer` → live **view-only** access in FigCraft
- **Instant Access Revocation:** downgrading or removing a member immediately revokes their active `figcraft-server` links and disconnects them.
- **Projects & `.figcraft` Files:** organize designs into projects, search recent files, create new blank `.figcraft` documents, or import existing `.figcraft` archives.
- **Embedded FigCraft Web Editor:** opens files directly in the official FigCraft WASM editor with real-time multiplayer collaboration and a compact Hub topbar.
- **Zero-Conflict Upgrades:** packages upstream `figcraft-web` and `figcraft-server` release binaries directly — upgrading FigCraft only requires bumping `FIGCRAFT_VERSION` in `Dockerfile`.

## Quick Start (Docker)

```bash
git clone https://github.com/ApenasGabs/figcraft-hub.git
cd figcraft-hub
PUBLIC_URL=https://figcraft.example.com docker compose up -d --build
```

Open `http://localhost:9003` (or your configured `PUBLIC_URL`) and create the first admin account.

## Architecture

```text
Browser ──► FigCraft Hub (Node + Hono + React + SQLite)
               ├── /api/*       Auth, Teams, Projects, Files, RBAC
               ├── /figcraft/*  Official FigCraft Web (WASM)
               ├── /ws/*        WebSocket proxy ──► internal figcraft-server (127.0.0.1:47900)
               └── CLI bridge   figcraft-server files add / links create / links revoke
```

`figcraft-server` stays private on `127.0.0.1:47900` inside the container. Only the Hub backend creates/revokes ephemeral join links according to each user's team role.

## Local Development

```bash
npm install
npm run typecheck
npm test
npm run build
```

## License

MIT
