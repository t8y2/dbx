// Read-only troubleshooting prompt a user can hand to a local AI agent when the
// macOS Keychain refuses access to the DBX secret-store key. Deliberately avoids
// `-w`/`-g` so neither the key nor any password can reach the agent transcript.
export interface MacKeychainPromptContext {
  errorCode?: string | null;
  errorDetail?: string | null;
  keySource?: string | null;
}

export function buildMacKeychainAgentPrompt(context: MacKeychainPromptContext): string {
  const facts = [`DBX error code: ${context.errorCode || "unknown"}`, context.errorDetail ? `Platform detail: ${context.errorDetail}` : null, context.keySource ? `Key source: ${context.keySource}` : null].filter(Boolean);
  return `DBX (a database client) cannot start on my Mac because the macOS Keychain refuses access to its encryption key.
${facts.join("\n")}

Please investigate READ-ONLY and report back. Rules:
- Never run delete, add, import, unlock, set-* or any other modifying \`security\` subcommand, and never change or delete a Keychain item.
- Never pass -w or -g to security, and never print, log or save any key or password.
- Do not modify anything under ~/Library/Application Support/dbx (ls -l only) and do not reinstall or reset DBX.
- Replace my user name and host name with <user> and <host> in your report.

Run and summarize:
1. sw_vers; uname -m
2. security find-generic-password -s com.dbx.app.secret-store.v1 -a local-data-encryption-key   (attributes only: does the item exist, and in which keychain?)
3. security dump-keychain ~/Library/Keychains/login.keychain-db 2>/dev/null | grep -c com.dbx.app.secret-store.v1   (count only: are there duplicates?)
4. security list-keychains -d user; security default-keychain -d user
5. security show-keychain-info ~/Library/Keychains/login.keychain-db   (locked? auto-lock settings?)
6. codesign -dv --verbose=4 /Applications/DBX.app 2>&1 | head -40
7. codesign --verify --deep --strict --verbose=2 /Applications/DBX.app 2>&1 | tail -5; spctl -a -vv /Applications/DBX.app 2>&1
8. ls -l "$HOME/Library/Application Support/dbx/"   (is secret.key present? permissions only)

Finish with a short summary: whether the Keychain item exists and is unique, whether the login keychain is locked, whether DBX.app is correctly signed (team ID), and anything suspicious. Do not delete or recreate anything on your own — tell me what you found and wait.`;
}
