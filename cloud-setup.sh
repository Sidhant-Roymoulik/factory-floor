# Paste into a cloud environment's setup script, after the line that installs Node.
# It runs in the folder that holds the checkouts, and its result is cached for sessions with other
# repos, so it names none: a session's first hook records the factory repos it started with.
mkdir -p .claude
cat > .claude/parent.sh <<'EOF'
cd "$(dirname "$0")" || exit 1
# rule: only repos present at the start are trusted, since a later clone could carry its own hooks
if [ ! -f factory-repos ]; then
  for lock in ../*/.claude/factory.lock; do
    repo=${lock%/.claude/factory.lock}
    [ -f "$repo/.git/HEAD" ] || continue
    echo "${repo#../}"
    [ -f parent.mts ] || cp "$repo/.claude/hooks/parent.mts" . 2>/dev/null
  done > factory-repos
  read -r repo < factory-repos && old_node=$(node "../$repo/.claude/hooks/node-version.mjs")
  if [ -n "$old_node" ]; then echo "$old_node"; exit 0; fi
fi
if [ -s factory-repos ] && [ -f parent.mts ]; then exec node parent.mts; fi
EOF
cat > .claude/settings.json <<'EOF'
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "bash \"$CLAUDE_PROJECT_DIR/.claude/parent.sh\"",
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
            "command": "bash \"$CLAUDE_PROJECT_DIR/.claude/parent.sh\"",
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
            "command": "bash \"$CLAUDE_PROJECT_DIR/.claude/parent.sh\""
          }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "bash \"$CLAUDE_PROJECT_DIR/.claude/parent.sh\"",
            "timeout": 300
          }
        ]
      }
    ]
  }
}
EOF
