# Paste into a cloud environment's setup script, after the line that installs Node.
# It runs in the folder that holds the checkouts, and its result is cached for sessions with other
# repos, so it names none: the hooks find the factory repos when they run.
mkdir -p .claude
cat > .claude/settings.json <<'EOF'
{
  "hooks": {
    "SessionStart": [
      {
        "matcher": "startup",
        "hooks": [
          {
            "type": "command",
            "command": "for f in \"$CLAUDE_PROJECT_DIR\"/*/.claude/hooks/parent.mts; do [ -f \"$f\" ] && exec node \"$f\"; done; exit 0",
            "timeout": 600
          }
        ]
      }
    ],
    "PreToolUse": [
      {
        "matcher": "Bash|Monitor|PowerShell",
        "hooks": [
          {
            "type": "command",
            "command": "for f in \"$CLAUDE_PROJECT_DIR\"/*/.claude/hooks/parent.mts; do [ -f \"$f\" ] && exec node \"$f\"; done; exit 0",
            "onFailure": "block"
          }
        ]
      }
    ],
    "PostToolUse": [
      {
        "matcher": "Edit|Write|NotebookEdit|Bash|PowerShell",
        "hooks": [
          {
            "type": "command",
            "command": "for f in \"$CLAUDE_PROJECT_DIR\"/*/.claude/hooks/parent.mts; do [ -f \"$f\" ] && exec node \"$f\"; done; exit 0"
          }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "for f in \"$CLAUDE_PROJECT_DIR\"/*/.claude/hooks/parent.mts; do [ -f \"$f\" ] && exec node \"$f\"; done; exit 0",
            "timeout": 300
          }
        ]
      }
    ]
  }
}
EOF
