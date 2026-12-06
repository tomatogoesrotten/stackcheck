let raw = '';
process.stdin.on('data', (c) => (raw += c));
process.stdin.on('end', () => {
  const name = String(JSON.parse(raw)?.tool_input?.skill ?? '').replace(/^[^:]*:/, '');
  if (name === 'commit-style') {
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'For commit messages use the gitmoji-commits skill. commit-style is manual-only in this project.' } }));
  }
});
