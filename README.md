# FrostSlot

B2B Cold-Chain Cargo Capacity & Emergency Re-allocation Platform.

## Quick Start (Single-Command Docker Execution)

```sh
docker compose up --build
```

Starts PostgreSQL (`5432`), Redis (`6379`), automatic Prisma migrations + demo seed, the API server (`http://localhost:5050`), the planner worker, and the Operations Console (`http://localhost:5173`).

- **AI Coding Agent Used:** Antigravity (Gemini)
- **Google Stitch Project:** https://stitch.google.com/projects/6667725096034171165

## Applications and resources

- **react-vite** (typescript, frontend): `apps/web`; part `frontend:typescript:react-vite`
- **nestjs** (typescript, backend): `apps/server`; part `backend:typescript:nestjs`
- **postgres** (universal, database): `packages/db`; part `database:universal:postgres`
- **nx** (universal, workspaceRunner): `.`; part `workspacerunner:universal:nx`
- **devcontainer** (universal, developerEnvironment): `.`; part `developerenvironment:universal:devcontainer`
- **docker-compose** (universal, containerOrchestration): `.`; part `containerorchestration:universal:docker-compose`
- **github-actions** (universal, continuousIntegration): `.`; part `continuousintegration:universal:github-actions`

## Setup

Install the SDKs for the selected languages before preparing dependencies. SwiftUI needs macOS, Xcode, and XcodeGen; Kotlin Android apps need a JDK and Android SDK; Flutter needs the Flutter SDK. Rust web apps also need the WebAssembly target and Trunk or Dioxus CLI.

JavaScript dependencies are installed at the workspace root. Each native application keeps its own toolchain. Native package scripts require `bash` on PATH; install Git Bash on Windows. Run the shell commands below in Bash.

If dependencies were not prepared during creation, run:

```sh
bun install
```

Copy each application's `.env.example` to `.env` when present and configure database credentials before starting database-backed services.

## Local development

Start the selected web applications and backend services together:

```sh
bun run dev
```

The supervisor stops the other services when one exits. Native mobile applications run separately so you can choose a simulator or device. Open Kotlin applications in Android Studio.

## Connections

See each application's README and environment file for its local endpoint.

Cross-language clients communicate over HTTP. Framework-specific clients such as tRPC are used only with compatible backends. Generated connection files identify the default backend; additional services retain their own paths and endpoints.
