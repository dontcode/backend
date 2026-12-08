#!/usr/bin/env node
/**
 * `dontcode`: says how DontCode connects to AI tools now.
 *
 * Its own server (`dontcode mcp`) and browser sign-in (`login`, `logout`,
 * `status`) went in 0.2.23 (the editor's docs/plans/one-ai-apps-server.md,
 * step 6): Claude Code, Cursor and other coding tools reach a person's apps
 * through www.dontcode.co/ai, as ChatGPT and Claude do, and an app's own code
 * uses this package with its project key. Every command prints the way in, to
 * stderr for `mcp` so a tool still launching it shows why it stopped.
 */

const AI_ADDRESS = 'https://www.dontcode.co/ai'

const CONNECT = `DontCode connects to your AI tools by one address: ${AI_ADDRESS}

  Claude Code   Add DontCode in Claude (claude.ai: Customize, Connectors).
                Claude Code signed in with the same Claude account has it too.
                On an API key instead, run:
                  claude mcp add --transport http dontcode ${AI_ADDRESS}
  Cursor and other coding tools
                Add a server with that address in the tool's settings.

Remove any old "dontcode" entry that runs "npx dontcode mcp" from .mcp.json or
.cursor/mcp.json. Signing in with a code from the browser is gone.

Your app's own code uses this package with its key: DONTCODE_API_KEY, made on
API Keys in your project, and DONTCODE_API_URL.

Every step: https://www.dontcode.co/en/docs/ai-apps
`

const command = process.argv[2]
switch (command) {
    case undefined:
    case 'help':
    case '-h':
    case '--help':
        process.stdout.write(CONNECT)
        break
    case 'mcp':
        // A tool that launched the old server reads stdout as its protocol, so
        // the words go to stderr, where it shows them, and the run fails.
        process.stderr.write(CONNECT)
        process.exit(1)
        break
    default:
        process.stderr.write(CONNECT)
        process.exit(1)
}
