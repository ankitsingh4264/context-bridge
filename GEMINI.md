# Context Bridge Workspace Rules

- Verify changes with `npm run typecheck && npm test && npm run eval` and `cd src-tauri && cargo test`.
- Rebuild the local MCP server with `npm run build:mcp` after editing `packages/core` or `packages/mcp`.

<!-- MELD:PITFALLS -->
## Meld Distilled Pitfalls (Do Not Repeat)
- Failed: target content not found in the file; the Target must exactly match existing file text, including whitespace
<!-- /MELD:PITFALLS -->
