<h1 align="center">Context Bridge</h1>
<p align="center">Floating macOS context monitor and local MCP memory bridge for Antigravity and Claude Code</p>

<p align="center"><code>git clone https://github.com/ankitsingh4264/context-bridge.git && cd context-bridge && npm install && npm run tauri:dev</code></p>

<p align="center">
  <a href="https://github.com/ankitsingh4264/context-bridge/stargazers"><img src="https://img.shields.io/github/stars/ankitsingh4264/context-bridge?style=for-the-badge&logo=github&color=34D399" alt="GitHub Stars" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/ankitsingh4264/context-bridge?style=for-the-badge&color=60A5FA" alt="MIT License" /></a>
  <a href="https://github.com/ankitsingh4264/context-bridge"><img src="https://img.shields.io/github/languages/top/ankitsingh4264/context-bridge?style=for-the-badge&color=F59E0B" alt="Top Language" /></a>
  <a href="https://github.com/ankitsingh4264/context-bridge/commits/main"><img src="https://img.shields.io/github/last-commit/ankitsingh4264/context-bridge?style=for-the-badge&color=A78BFA" alt="Last Commit" /></a>
</p>

<p align="center">
  <img src="docs/screenshots/hero-overview.png" alt="Context Bridge floating overlay showing an 84% exhausted session with Angry Crimson Blaze on a glowing red stage ring" width="100%" />
</p>

---

<details>
<summary><strong>Table&nbsp;of&nbsp;Contents</strong></summary>

- [Quickstart](#quickstart)
- [Interactive UI Showcase](#interactive-ui-showcase)
- [Usage Examples](#usage-examples)
- [Why Context Bridge?](#why-context-bridge)
- [Fresh-Chat Handoff vs `/compact`](#fresh-chat-handoff-vs-compact)
- [How It Works](#how-it-works)
  - [Smart macOS Auto-Show/Hide Overlay](#smart-macos-auto-showhide-overlay)
  - [Accurate Token Math & Context Hygiene](#accurate-token-math--context-hygiene)
  - [Local 6-Tool MCP Server](#local-6-tool-mcp-server)
- [MCP Tool Reference](#mcp-tool-reference)
- [AI Eval Benchmarks](#ai-eval-benchmarks)
- [Commands & Build Modes](#commands--build-modes)
- [Configuration & Storage](#configuration--storage)
- [Project Structure](#project-structure)
- [License](#license)

</details>

---

## Quickstart

### Prerequisites

- macOS (Apple Silicon or Intel) for the native floating `NSPanel` overlay
- Node.js `>= 22.15` (uses built-in `node:sqlite`)
- Rust toolchain (`rustup` and `cargo`)

### 1. Clone, Install, and Build

```bash
git clone https://github.com/ankitsingh4264/context-bridge.git
cd context-bridge
npm install
npm run build
```

### 2. Wire the Local MCP Bridge (Optional, One-Time)

```bash
# Install the Antigravity plugin bundle (~/.gemini/config/plugins/meld/)
npm run install:plugin

# Install for both Antigravity and Claude Code (atomic write to ~/.claude.json)
npm run install:plugin -- --claude
```

### 3. Launch Context Bridge

Pick the mode that fits your workflow:

```bash
# Dev Mode: live Vite + Rust hot reload
npm run tauri:dev

# Standalone Release Binary (no dev server needed)
npm run build
(cd src-tauri && cargo build --release --features tauri/custom-protocol)
./src-tauri/target/release/meld

# Clickable macOS App Bundle (outputs src-tauri/target/release/bundle/macos/Context Bridge.app)
npm run tauri:build
```

> **macOS Rust PATH note:** Run `export PATH="$HOME/.cargo/bin:$PATH"` first if your shell cannot find `cargo`.

To preview the floating UI in a browser without compiling Rust, run `npm run dev` and open `http://localhost:1420`.

---

## Interactive UI Showcase

Blaze, the floating companion sprite, tracks active prompt fill against your model's usable auto-compaction window.

<table>
  <thead>
    <tr>
      <th width="50%">Calm Emerald Blaze (<code>&lt; 80%</code>)</th>
      <th width="50%">Angry Imposter Blaze (<code>&gt;= 80%</code>)</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td><img src="docs/screenshots/calm-emerald-state.png" alt="Calm Emerald Blaze at 43% used (68.9k / 160k)" width="100%" /></td>
      <td><img src="docs/screenshots/hero-overview.png" alt="Angry Crimson Blaze at 84% exhausted (134.4k / 160k)" width="100%" /></td>
    </tr>
    <tr>
      <td><strong>43% used (68.9k / 160k):</strong> Healthy headroom on a mint stage ring with live session selector, signal counts, and secret audit footer.</td>
      <td><strong>84% exhausted (134.4k / 160k):</strong> Crimson Imposter Blaze pulses on a red ring, flags retry loops, and highlights <code>Old history and logs</code> (90% trimmable).</td>
    </tr>
  </tbody>
</table>

Click Blaze to open the 5-step handoff flow. Drag the token pill or panel header to reposition the overlay, or press `Esc` to collapse back to the mascot.

#### Step 2: Pick What Moves Over

Toggle `Goal`, `Files`, `Decisions`, `Pitfalls`, and `Logs` with a live size projection (`−99% smaller`). The `Secrets` card stays locked on **Masked**.

<p align="center">
  <img src="docs/screenshots/step2-context-picker.png" alt="Step 2 Context Picker showing Keep, Drop, and Masked cards with -99% smaller badge" width="94%" />
</p>

#### Step 3: Set Packet Density & Peek Raw Packet

Slide across 4 density tiers (`Full`, `Balanced`, `Compact`, `Minimal`) down to `~1.2k / 160k` (`−99% trimmed`), then expand **Peek raw packet** to inspect the scrubbed 8-section Markdown before transfer.

<p align="center">
  <img src="docs/screenshots/step3-density-preview.png" alt="Step 3 Packet Density slider at -99% trimmed (~1.2k / 160k) with expanded raw Markdown handoff packet" width="94%" />
</p>

#### Step 4: Choose Destination & Save Pitfalls

Target a **Fresh Antigravity chat** or **Claude Code MCP**, keep **Save pitfalls to `GEMINI.md`** (or `CLAUDE.md`) checked, install the local MCP plugin in one click, and run **Create handoff**.

<p align="center">
  <img src="docs/screenshots/step4-destination.png" alt="Step 4 Destination picker with Fresh Antigravity chat, Claude Code MCP, GEMINI.md pitfalls toggle, and Install MCP plugin button" width="94%" />
</p>

Step 5 writes the packet to local SQLite, copies the scrubbed Markdown to your macOS clipboard via `pbcopy`, and returns Blaze to calm emerald.

---

## Usage Examples

<details>
<summary><strong>Rescue an Exhausted Antigravity Chat</strong></summary>

1. Blaze turns crimson (`>= 80%`) or Step 1 flags a retry loop.
2. Click Blaze -> **Trim context** -> keep `Goal`, `Files`, `Decisions`, and `Pitfalls` (leave `Logs` dropped).
3. Choose **Minimal** or **Compact**, pick **Fresh Antigravity chat**, and click **Create handoff**.
4. Open a new Antigravity conversation and either paste (`Cmd+V`) or prompt:

```text
Load the latest handoff packet for this workspace with meld_get_handoff.
```

</details>

<details>
<summary><strong>Hand Off Active Work from Antigravity to Claude Code</strong></summary>

1. Run through Steps 1 to 3 in the overlay while coding in Antigravity.
2. In Step 4, select **Claude Code MCP** and click **Create handoff**.
3. Open Claude Code in the same repository and ask:

```text
Call meld_get_handoff for this workspace and resume from the verified file list.
```

Claude Code reads the goal, grounded file paths, locked decisions, ruled-out dead ends, and verification command straight from the shared SQLite database.

</details>

<details>
<summary><strong>Recall Past Decisions Without Dumping Full Transcripts (3-Layer Search)</strong></summary>

```text
1. Call meld_search with query "SQLite WAL tombstone" to scan 1-line index rows (~50 tokens each).
2. Call meld_timeline around the matching anchor_id to inspect neighboring decisions.
3. Call meld_get_details with only the 2 IDs we need.
```

Agents inspect compact FTS5 index rows before fetching full scrubbed narratives, keeping prompt bloat out of active memory.

</details>

<details>
<summary><strong>Persist Ruled-Out Dead Ends to Project Rules</strong></summary>

Leave **Save pitfalls to `GEMINI.md`** (or `CLAUDE.md` when targeting Claude Code) checked in Step 4. Context Bridge updates a single managed block with atomic file writes and skips duplicate lines plus transient network/MCP errors:

```markdown
<!-- MELD:PITFALLS -->
## Distilled Pitfalls (Managed by Meld)
- Do not read active context from CHECKPOINT compaction records.
- Do not point integration tests at default Redis port 6379.
<!-- /MELD:PITFALLS -->
```

</details>

<details>
<summary><strong>Check Live Headroom and Loop Risk from Inside an Agent</strong></summary>

```text
Call meld_context_status for this workspace before starting the refactor.
```

The tool returns active token count, usable window fill percentage, cumulative token spend, estimated USD cost, and doom-loop risk (`none`, `warn`, or `critical`).

</details>

---

## Why Context Bridge?

- **Zero-LLM local distillation:** Context Bridge parses transcripts, strips ANSI logs, masks secrets, detects loops, and formats packets on your CPU. No cloud backend, no telemetry, and no extra model calls.
- **Accurate active-window math:** Naive token counters sum turns across the whole transcript and report cumulative spend instead of prompt occupancy. Context Bridge separates live prompt fill from cumulative tokens, ignores Antigravity `CHECKPOINT` summarization spikes, and deduplicates Claude Code streaming JSONL lines with Last-Write-Wins rules.
- **Locked secret scrubbing:** Ten deterministic regex rule families mask OpenAI, Anthropic, Google, GitHub, and AWS keys, JWTs, Bearer tokens, PEM private keys, `.env` credential assignments, and `<private>...</private>` blocks before any byte reaches SQLite, MCP output, or your clipboard.
- **4-signal doom-loop detection:** Flags exact command repeats, alternating edit/fail cycles, repeated read thrashing with zero edits, and identical stderr stagnation using Jaccard similarity.
- **Cross-harness continuity:** One shared SQLite WAL + FTS5 database and a 6-tool stdio MCP server (`< 800` total schema tokens) connect Antigravity and Claude Code on the same machine.
- **Non-intrusive fullscreen macOS overlay:** Floats above native macOS Fullscreen Spaces without stealing focus, and hides when you switch to browsers, Finder, or chat apps.

---

## Fresh-Chat Handoff vs `/compact`

Built-in `/compact` commands summarize your existing conversation in place inside a single harness. Context Bridge takes a different approach: it reads your transcript read-only and prepares a clean, scrubbed continuation packet for a **brand-new thread** or a **different coding harness**, leaving your original chat untouched.

| Capability | Context Bridge (Fresh-Chat Handoff) | In-Thread `/compact` |
|---|---|---|
| Modifies current chat history | No (read-only transcript scan) | Yes (rewrites current thread) |
| Cross-harness transfer (`Antigravity <-> Claude Code`) | Yes (shared SQLite + MCP) | No (locked to one harness) |
| Runs external LLM summarization calls | No (deterministic CPU pipeline) | Yes (uses model tokens & latency) |
| Selective chunk pruning (drop raw logs, keep decisions/pitfalls) | Yes (6 interactive cards + 4 density tiers) | No (opaque summary prompt) |
| Guaranteed secret masking before handoff | Yes (locked `Secrets` card, 10 rule families) | Harness-dependent |
| Output delivery | Shared MCP (`meld_get_handoff`) + `pbcopy` clipboard | Same thread only |

Use `/compact` to stay inside one long thread. Use Context Bridge to break out of a bloated or looping thread, start fresh at ~1% window fill, or move verified working memory between Antigravity and Claude Code.

---

## How It Works

```text
+-----------------------------------+     +-----------------------------------+
|  Antigravity Local Transcripts    |     |  Claude Code Local Transcripts    |
|  ~/.gemini/antigravity/brain/*    |     |  ~/.claude/projects/*/*.jsonl     |
+-----------------+-----------------+     +-----------------+-----------------+
                  |  (read-only file watcher)               |
                  +-------------------+---------------------+
                                      v
                  +-----------------------------------------+
                  |   Rust Native Engine (src-tauri/src/)   |
                  |   - Live watcher & active token math    |
                  |   - Secret scrubber & 4-signal loop AI  |
                  |   - 8-section distiller & rules writer  |
                  |   - macOS NSPanel auto-show/hide layer  |
                  +----------+-------------------+----------+
                             |                   |
           Tauri IPC events  v                   v  SQLite WAL + FTS5
         +--------------------------+   +----------------------------------+
         |   React 19 Floating UI   |   |  ~/Library/Application Support/  |
         |   (src/, Tailwind v4)    |   |  Meld/meld.db (Shared Store)     |
         +--------------------------+   +----------------+-----------------+
                                                         |
                                                         v
                                        +----------------------------------+
                                        |  Local Stdio MCP Server (6 tools)|
                                        |  dist-mcp/mcp/server.js          |
                                        |  (< 800 schema tokens total)     |
                                        +--------+----------------+--------+
                                                 |                |
                                                 v                v
                                           Antigravity       Claude Code
```

### Smart macOS Auto-Show/Hide Overlay

Normal macOS windows drop back to Desktop Space 1 whenever you enter a native fullscreen IDE. In [`src-tauri/src/lib.rs`](src-tauri/src/lib.rs), Context Bridge runs with `ActivationPolicy::Accessory` (no Dock icon), promotes Tauri's window to a non-activating `NSPanel` subclass (`MeldOverlayPanel`) with `CanJoinAllSpaces | FullScreenAuxiliary | Stationary | IgnoresCycle`, and floats at `NSPopUpMenuWindowLevel` (`101`).

A lightweight foreground watcher polls `NSWorkspace.sharedWorkspace.frontmostApplication` every 250ms (`classify_frontmost_app`):

| Frontmost macOS App | Overlay Behavior |
|---|---|
| **Antigravity** (App or IDE) or **Claude Desktop** | Shows in the bottom-right corner |
| **Terminals & Editors** (`Terminal`, `iTerm2`, `Ghostty`, `Warp`, `Kitty`, `Alacritty`, `WezTerm`, `Hyper`, `VS Code`, `VS Code Insiders`, `Cursor`, `Zed`) while a Claude Code session or `claude` CLI process runs | Shows in the bottom-right corner |
| **Context Bridge** itself (while dragging or clicking controls) | Keeps current visibility state |
| **All other apps** (Chrome, Safari, Arc, Finder, Slack, Notes, etc.) | Hides out of the way |

The macOS menu bar tray icon lets you override visibility anytime via **Show / Hide Context Bridge**, **Snap to Bottom-Right**, and **Quit Context Bridge**.

### Accurate Token Math & Context Hygiene

1. **Active vs Cumulative Token Math ([`src-tauri/src/watcher.rs`](src-tauri/src/watcher.rs), [`packages/core/parsers/`](packages/core/parsers/)):**
   - **Antigravity:** Reads active context from the latest `PLANNER_RESPONSE` (`input_tokens + cache_read_tokens + output_tokens`). Counts `CHECKPOINT` compaction prompts toward cumulative spend only and sets a compaction badge instead of spiking active window fill. Filters out subagents (`nesting_depth > 0`) and killed threads via read-only inspection of `conversation_summaries.db`.
   - **Claude Code:** Applies Last-Write-Wins deduplication on `message.id:requestId`, drops API error rows (`isApiErrorMessage`), keeps sidechain subagent tokens out of active fill, and resets active occupancy on `compact_boundary`.
2. **Doom-Loop Detection ([`packages/core/doomLoop.ts`](packages/core/doomLoop.ts), [`src-tauri/src/hygiene.rs`](src-tauri/src/hygiene.rs)):**

| Signal | Trigger Condition | Risk Level |
|---|---|---|
| `exact_repeat` | Same tool and normalized arguments invoked 3+ times in the trailing 16-event window | `warn` (`critical` on error or 4+ repeats) |
| `alternating_cycle` | Period-2 `A -> B -> A -> B -> A -> B` edit/test retry loop (3+ full cycles) | `critical` |
| `read_thrash` | 4+ reads of the same file after the last edit with zero edits in between | `warn` |
| `stderr_stagnation` | 3 consecutive tool errors with `> 0.8` lexical Jaccard similarity (timestamps, ANSI codes, line numbers stripped) | `critical` |

3. **Secret Scrubbing ([`packages/core/secretScanner.ts`](packages/core/secretScanner.ts), [`src-tauri/src/hygiene.rs`](src-tauri/src/hygiene.rs)):** Idempotent redaction across 10 rule families (`<private>` spans, PEM private keys, Anthropic `sk-ant-*`, OpenAI/generic `sk-*`, Google `AIza*`, GitHub `ghp_`/`github_pat_`/`gho_`/`ghu_`, AWS `AKIA*`, JWTs, HTTP `Bearer` tokens, and `.env` secret assignments).
4. **8-Section Handoff Packet & 4 Density Tiers ([`packages/core/distiller.ts`](packages/core/distiller.ts)):** Structures each packet into `1. Goal`, `2. Completed + Verification Proof`, `3. Immediate Next Steps`, `4. Decisions`, `5. Ruled-Out Dead Ends`, `6. Open Questions`, `7. Exact Files + Verify Command` (verified on disk against your workspace to prevent hallucinated paths), and `8. Verbatim Tail`.

| Density Tier | Target Ratio | Content Budget |
|---|---|---|
| **Full** | `100%` | Up to 8 items/section, 20 grounded files, 3 verbatim tail turns, optional pruned logs |
| **Balanced** | `~62%` | Up to 5 items/section, 12 grounded files, 2 verbatim tail turns |
| **Compact** | `~36%` | Up to 3 items/section, 8 grounded files, 2 short tail turns, raw logs excluded |
| **Minimal** | `~22%` | Up to 2 items/section, 6 grounded files, 1 tail turn, tightest continuation format |

### Local 6-Tool MCP Server

Context Bridge runs a local stdio MCP server ([`packages/mcp/server.ts`](packages/mcp/server.ts)) compiled to `dist-mcp/mcp/server.js`. All 6 tool definitions fit under **800 BPE tokens** total (`cl100k_base` via `js-tiktoken`), avoiding the prompt tax of bloated MCP tool catalogs.

---

## MCP Tool Reference

> **Naming compatibility note:** All 6 MCP tool identifiers retain the `meld_` prefix (and the Antigravity plugin installs to `~/.gemini/config/plugins/meld`) so existing Antigravity and Claude Code MCP configurations stay stable across updates.

| Tool | Layer / Role | Key Arguments | Behavior |
|---|---|---|---|
| `meld_get_handoff` | Handoff Recall | `workspace?`, `handoff_id?`, `include_verbatim_tail?`, `max_tokens?` (100 to 8000, default 2500) | Loads the latest scrubbed handoff packet for a workspace, marks it consumed by the calling harness, and enforces `max_tokens`. |
| `meld_save_checkpoint` | Memory Write | `workspace`, `kind` (`decision` \| `dead_end` \| `bugfix` \| `handoff` \| `note`), `title`, `body`, `files?`, `verify_cmd?`, `supersedes_id?` | Scrubs and persists an observation (and creates a handoff packet when `kind = "handoff"`). Deduplicates via content hash and respects soft-delete tombstones. |
| `meld_search` | Layer 1 (Index) | `query`, `workspace?`, `kinds?`, `file_path?`, `limit?` (1 to 25) | Runs SQLite FTS5 search (`porter unicode61`) and returns compact 1-line index rows with token estimates. |
| `meld_timeline` | Layer 2 (Context) | `anchor_id?`, `session_id?`, `before?` (default 5), `after?` (default 5) | Fetches chronological neighbors around an observation ID or session so agents see what happened right before and after a hit. |
| `meld_get_details` | Layer 3 (Full Body) | `ids` (1 to 10 IDs), `max_tokens?` (default 3000) | Batch-fetches full scrubbed narratives, facts, grounded files, `verify_cmd`, and `raw_ref` pointers for selected IDs only. |
| `meld_context_status` | Live Telemetry | `workspace?`, `session_id?` | Reports active token occupancy, window size, usable limit, fill %, cumulative tokens, estimated cost (USD), and doom-loop risk (falls back to live transcript discovery). |

---

## AI Eval Benchmarks

Run the deterministic evaluation suite with `npm run eval` ([`packages/evals/runEvals.ts`](packages/evals/runEvals.ts)). It tests 3 real-format transcript fixtures across all 4 density tiers (`full`, `balanced`, `compact`, `minimal`) and inspects both rendered Markdown and raw SQLite database bytes for leaked secrets.

| Fixture | Active Tokens | Raw Transcript Tokens | Minimal Packet Tokens | Active Reduction | Raw Reduction | Secret Redaction | Hallucinated Paths | Loop Detection | Status |
|---|---:|---:|---:|---:|---:|---:|---:|---|---|
| `bloated-antigravity` | 72,410 | 7,844 | 377 | **99.5%** | 95.2% | **100%** | **0** | `critical` | PASS |
| `bloated-claude-code` | 68,920 | 7,604 | 320 | **99.5%** | 95.8% | **100%** | **0** | `critical` | PASS |
| `healthy-antigravity` | 18,400 | 629 | 237 | **98.7%** | 62.3% | **100%** | **0** | `none` | PASS |

Full verification suite:

```bash
npm run typecheck && npm test && npm run eval
cd src-tauri && cargo test
```

- **Vitest (`npm test`):** 20 unit and live stdio JSON-RPC integration tests covering `js-tiktoken`, secret scrubbing, all 4 loop detectors, log pruning, Antigravity `CHECKPOINT` guard, Claude Code LWW dedup, FTS5 tombstones, rules writing, and all 6 MCP tools over stdio.
- **Rust (`cargo test`):** 9 native backend tests covering secret scrubbing, Antigravity/Claude Code token math, doom-loop detection, SQLite WAL + FTS5 roundtrips, Antigravity envelope hygiene, and macOS foreground app classification.

---

## Commands & Build Modes

| Command | Purpose |
|---|---|
| `npm run tauri:dev` | Launch the floating desktop overlay with Vite + Rust hot reload |
| `npm run dev` | Run the React UI in browser preview mode at `http://localhost:1420` |
| `npm run build` | Build the production UI (`dist/`) and compile the stdio MCP server (`dist-mcp/mcp/server.js`) |
| `npm run build:ui` | Build only the React frontend bundle (`dist/`) |
| `npm run build:mcp` | Rebuild only the local MCP server after editing `packages/core` or `packages/mcp` |
| `cd src-tauri && cargo build --release --features tauri/custom-protocol` | Compile the standalone release binary (`src-tauri/target/release/meld`) with embedded frontend assets |
| `npm run tauri:build` | Package the clickable macOS `Context Bridge.app` and `.dmg` bundle |
| `npm run install:plugin` | Install the Antigravity MCP plugin bundle (`-- --claude` also merges `~/.claude.json`) |
| `npm run mcp` | Start the 6-tool stdio MCP server via `tsx` |
| `npm run typecheck` | Run TypeScript typechecking for both frontend and core/MCP |
| `npm test` | Run the Vitest unit and stdio MCP integration test suite |
| `npm run eval` | Run the 3-fixture x 4-density AI engineering eval harness |
| `cd src-tauri && cargo test` | Run all Rust native backend tests |

---

## Configuration & Storage

Context Bridge stores all state on your local disk. Delete the SQLite file anytime to wipe saved handoffs and observations.

- **macOS SQLite DB:** `~/Library/Application Support/Meld/meld.db` (WAL mode + FTS5)
- **Linux / XDG fallback:** `$XDG_DATA_HOME/meld/meld.db` or `~/.local/share/meld/meld.db`
- **Antigravity plugin bundle:** `~/.gemini/config/plugins/meld/` (`plugin.json`, `mcp_config.json`, `rules/meld.md`, `assets/logo.svg`)
- **Transcript sources (read-only):** `~/.gemini/antigravity/brain/`, `~/.gemini/antigravity/conversation_summaries.db`, and `~/.claude/projects/*/*.jsonl`

<details>
<summary><strong>Environment Variables</strong></summary>

| Variable | Default | Purpose |
|---|---|---|
| `MELD_DB_PATH` | `~/Library/Application Support/Meld/meld.db` | Override the shared SQLite database path for both the Tauri app and MCP server |
| `MELD_HARNESS` | `antigravity` | Identifies the calling MCP harness (`antigravity`, `claude_code`, or `codex`) |
| `MELD_DISABLE_LIVE_DISCOVERY` | unset (`0`) | Set to `1` to disable live transcript fallback in `meld_context_status` (used in isolated tests) |

</details>

<details>
<summary><strong>Manual Claude Code MCP Registration</strong></summary>

If you prefer registering via the Claude CLI instead of `npm run install:plugin -- --claude`, build the MCP bundle first and register the compiled server:

```bash
npm run build:mcp
claude mcp add meld -- node --no-warnings "$(pwd)/dist-mcp/mcp/server.js"
```

</details>

---

## Project Structure

```text
context-bridge/
├── docs/screenshots/                 # Retina UI screenshots used in this README
├── src/                              # React 19 + TypeScript + Tailwind v4 floating overlay
│   ├── App.tsx                       # Overlay shell, 5-step router, mood state, preview frame
│   ├── lib/bridge.ts                 # Tauri IPC client and browser preview fallback
│   ├── assets/mascots/               # Calm Emerald and Angry Crimson Blaze sprites
│   └── components/
│       ├── MeldMascot.tsx            # Floating stage ring + Happy/Angry Blaze morph
│       ├── SessionPulseStep.tsx      # Step 1: usage fill, loop alert, signal counts, log noise
│       ├── ContextPickerStep.tsx     # Step 2: 6 memory cards with locked secret masking
│       ├── DensityStep.tsx           # Step 3: 4-tier compression slider + raw packet peek
│       ├── DestinationStep.tsx       # Step 4: target harness, rules toggle, MCP installer
│       └── TransferCompleteStep.tsx  # Step 5: confirmation, token savings, clipboard copy
├── src-tauri/                        # Tauri 2 + Rust native engine
│   ├── tauri.conf.json               # Transparent frameless overlay & bundle metadata
│   ├── Cargo.toml                    # Rust dependencies (tauri 2, rusqlite, notify, objc2, regex)
│   └── src/
│       ├── lib.rs                    # Tauri commands, macOS NSPanel, auto-show/hide, tray menu
│       ├── watcher.rs                # Antigravity & Claude Code transcript discovery + token math
│       ├── hygiene.rs                # Rust secret scrubber, loop detector, 8-section distiller
│       ├── db.rs                     # Shared SQLite WAL + FTS5 store
│       └── models.rs                 # Shared IPC data structures
├── packages/                         # Shared TypeScript core, MCP server, and eval harness
│   ├── shared/types.ts               # Canonical types shared across UI, Core, and MCP
│   ├── core/
│   │   ├── parsers/                  # Antigravity & Claude Code transcript parsers
│   │   ├── secretScanner.ts          # 10-family secret detector & idempotent redactor
│   │   ├── doomLoop.ts               # 4-signal stuck-agent loop detector
│   │   ├── logPruner.ts              # ANSI stripping and stack-trace collapsing
│   │   ├── distiller.ts              # 4-tier, 8-section handoff packet generator
│   │   ├── rulesWriter.ts            # Idempotent GEMINI.md / CLAUDE.md pitfalls updater
│   │   ├── tokenizer.ts              # BPE token counting via js-tiktoken (cl100k_base)
│   │   └── store.ts                  # Node SQLite WAL + FTS5 client matching Rust db.rs
│   ├── mcp/server.ts                 # 6-tool stdio MCP server (< 800 schema tokens)
│   └── evals/runEvals.ts             # Automated AI eval harness (3 fixtures x 4 densities)
├── plugin/install-plugin.mjs         # One-click Antigravity & Claude Code MCP installer
├── fixtures/                         # Sanitized Antigravity & Claude Code JSONL eval transcripts
├── tests/core.test.ts                # Vitest unit + stdio MCP integration test suite
└── LICENSE                           # MIT License
```

---

## License

MIT License. See [LICENSE](LICENSE) for full text.
