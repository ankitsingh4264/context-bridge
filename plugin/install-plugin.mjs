#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const MCP_SERVER_JS = path.join(REPO_ROOT, "dist-mcp", "mcp", "server.js");
const SOURCE_LOGO_SVG = path.join(__dirname, "assets", "logo.svg");

const FALLBACK_LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120" viewBox="0 0 120 120" fill="none"><circle cx="60" cy="60" r="46" fill="#0A0B0E" stroke="#34D399" stroke-width="4"/><path d="M40 58 Q48 48 56 58 M64 58 Q72 48 80 58" stroke="#F4F6FA" stroke-width="4" stroke-linecap="round"/><path d="M44 72 Q60 84 76 72" stroke="#F4F6FA" stroke-width="4" stroke-linecap="round"/></svg>`;

function parseArgs(argv) {
  const opts = {
    targetDir: path.join(os.homedir(), ".gemini", "config", "plugins", "meld"),
    installClaude: false,
    claudeConfigPath: path.join(os.homedir(), ".claude.json"),
    jsonOutput: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--target" && argv[i + 1]) {
      opts.targetDir = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith("--target=")) {
      opts.targetDir = path.resolve(arg.slice("--target=".length));
    } else if (arg === "--claude") {
      opts.installClaude = true;
    } else if (arg === "--claude-config" && argv[i + 1]) {
      opts.claudeConfigPath = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith("--claude-config=")) {
      opts.claudeConfigPath = path.resolve(arg.slice("--claude-config=".length));
    } else if (arg === "--json") {
      opts.jsonOutput = true;
    }
  }
  return opts;
}

function resolveDefaultDbPath() {
  if (process.env.MELD_DB_PATH && process.env.MELD_DB_PATH.trim().length > 0) {
    return process.env.MELD_DB_PATH.trim();
  }
  if (process.platform === "darwin") {
    return path.join(
      os.homedir(),
      "Library",
      "Application Support",
      "Meld",
      "meld.db",
    );
  }
  const xdg =
    process.env.XDG_DATA_HOME ?? path.join(os.homedir(), ".local", "share");
  return path.join(xdg, "meld", "meld.db");
}

function atomicWriteFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.meld.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, filePath);
}

function buildPluginManifest() {
  return {
    $schema: "https://antigravity.google/schemas/v1/plugin.json",
    name: "meld",
    displayName: "Context Bridge",
    version: "0.1.0",
    description:
      "Local working memory, context-rot detection, and lossless cross-session handoff packets.",
    logo: "assets/logo.svg",
    author: {
      name: "Context Bridge",
    },
    license: "MIT",
    keywords: ["memory", "context", "handoff", "mcp"],
    suggestedPrompts: [
      "Load the latest Meld handoff packet for this workspace",
      "Save a Meld checkpoint of our architecture decisions and active files",
    ],
  };
}

function buildMcpConfig() {
  return {
    mcpServers: {
      meld: {
        command: "node",
        args: ["--no-warnings", MCP_SERVER_JS],
        env: {
          MELD_HARNESS: "antigravity",
        },
        timeoutSeconds: 60,
        tools: {
          meld_get_handoff: { eager: true },
          meld_save_checkpoint: { eager: true },
        },
      },
    },
  };
}

function buildMeldRuleMarkdown() {
  return [
    "---",
    "trigger: model_decision",
    "description: Recall Meld cross-session handoff packets or save working-memory checkpoints",
    "---",
    "",
    "# Meld Context Memory Protocol",
    "",
    "- At the start of a fresh session or when resuming work in a workspace, call `meld_get_handoff` first to load the distilled 8-section handoff packet.",
    "- Use 3-layer progressive disclosure for past context: call `meld_search` (compact index) -> `meld_timeline` (chronological neighbors) -> `meld_get_details` (selected IDs only).",
    "- When you make an important architectural decision, hit a dead end, or finish a verified milestone, call `meld_save_checkpoint` with exact file paths and verify commands.",
    "- Before large refactors or long retry loops, call `meld_context_status` to inspect active context headroom and loop risk.",
    "",
  ].join("\n");
}

function checkAntigravityDisabledWarning() {
  const configPath = path.join(os.homedir(), ".gemini", "config", "config.json");
  if (!fs.existsSync(configPath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, "utf8"));
    if (raw?.plugins?.meld?.enabled === false) {
      return `Note: ~/.gemini/config/config.json has plugins.meld.enabled = false. Re-enable Meld in Plugins Manager to activate.`;
    }
  } catch {
    return null;
  }
  return null;
}

function mergeClaudeMcpConfig(claudeConfigPath) {
  let existing = {};
  if (fs.existsSync(claudeConfigPath)) {
    const text = fs.readFileSync(claudeConfigPath, "utf8").trim();
    if (text.length > 0) {
      existing = JSON.parse(text);
    }
  }

  const next = {
    ...existing,
    mcpServers: {
      ...(existing.mcpServers && typeof existing.mcpServers === "object"
        ? existing.mcpServers
        : {}),
      meld: {
        type: "stdio",
        command: "node",
        args: ["--no-warnings", MCP_SERVER_JS],
        env: {
          MELD_HARNESS: "claude_code",
        },
      },
    },
  };

  atomicWriteFile(claudeConfigPath, `${JSON.stringify(next, null, 2)}\n`);
  return claudeConfigPath;
}

export function installMeldPlugin(opts = parseArgs([])) {
  const targetDir = opts.targetDir;
  const rulesDir = path.join(targetDir, "rules");
  const assetsDir = path.join(targetDir, "assets");

  fs.mkdirSync(rulesDir, { recursive: true });
  fs.mkdirSync(assetsDir, { recursive: true });

  atomicWriteFile(
    path.join(targetDir, "plugin.json"),
    `${JSON.stringify(buildPluginManifest(), null, 2)}\n`,
  );
  atomicWriteFile(
    path.join(targetDir, "mcp_config.json"),
    `${JSON.stringify(buildMcpConfig(), null, 2)}\n`,
  );
  atomicWriteFile(
    path.join(rulesDir, "meld.md"),
    buildMeldRuleMarkdown(),
  );

  const logoContent = fs.existsSync(SOURCE_LOGO_SVG)
    ? fs.readFileSync(SOURCE_LOGO_SVG, "utf8")
    : FALLBACK_LOGO_SVG;
  atomicWriteFile(path.join(assetsDir, "logo.svg"), logoContent);

  const claudeDetected =
    fs.existsSync(path.join(os.homedir(), ".claude")) ||
    fs.existsSync(path.join(os.homedir(), ".config", "claude")) ||
    fs.existsSync(opts.claudeConfigPath);

  let claudeMergedPath = null;
  if (opts.installClaude) {
    claudeMergedPath = mergeClaudeMcpConfig(opts.claudeConfigPath);
  }

  const claudeCodeCommand = `claude mcp add meld -- node --no-warnings ${MCP_SERVER_JS}`;
  const disabledWarning = checkAntigravityDisabledWarning();

  return {
    antigravityPluginDir: targetDir,
    antigravityInstalled: true,
    claudeCodeDetected: claudeDetected || Boolean(claudeMergedPath),
    claudeCodeCommand,
    claudeMergedPath,
    dbPath: resolveDefaultDbPath(),
    serverPath: MCP_SERVER_JS,
    disabledWarning,
  };
}

const isDirectEntry =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectEntry) {
  const opts = parseArgs(process.argv.slice(2));
  const result = installMeldPlugin(opts);

  if (opts.jsonOutput) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(`Installed Meld Antigravity plugin bundle:\n`);
    process.stdout.write(`  Directory : ${result.antigravityPluginDir}\n`);
    process.stdout.write(`  MCP server: ${result.serverPath}\n`);
    process.stdout.write(`  Shared DB : ${result.dbPath}\n`);
    if (result.disabledWarning) {
      process.stdout.write(`  Warning   : ${result.disabledWarning}\n`);
    }
    if (result.claudeMergedPath) {
      process.stdout.write(
        `  Claude MCP: atomically merged into ${result.claudeMergedPath}\n`,
      );
    } else {
      process.stdout.write(
        `\nTo register Meld with Claude Code, run:\n  ${result.claudeCodeCommand}\n` +
          `Or re-run this installer with --claude to merge ~/.claude.json atomically.\n`,
      );
    }
  }
}
