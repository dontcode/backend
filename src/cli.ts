#!/usr/bin/env node
/**
 * `dontcode`: says how DontCode connects to AI tools, and brings an app made elsewhere.
 *
 * Its own server (`dontcode mcp`) and its sign-in by a code (`login`, `status`) went in 0.2.23
 * (the editor's docs/plans/one-ai-apps-server.md, step 6): Claude Code, Cursor and other coding
 * tools reach a person's apps through www.dontcode.co/ai, as ChatGPT and Claude do, and an app's
 * own code uses this package with its project key. `bring` (the editor's
 * docs/plans/doors-from-the-feature-review.md, C1) sends a folder there as a coding agent does,
 * signed in through the browser as one is, and `logout` ends that sign-in. Every other command
 * prints the way in, to stderr for `mcp` so a tool still launching it shows why it stopped.
 */
import { bring, bringArgs } from './cli/bring'
import { openBrowser } from './cli/open-browser'
import { putFile } from './cli/send'
import { SITE, configDir, signOut } from './cli/sign-in'

const AI_ADDRESS = `${SITE}/ai`

const CONNECT = `DontCode connects to your AI tools by one address: ${AI_ADDRESS}

  Claude Code   Add DontCode in Claude (claude.ai: Customize, Connectors).
                Claude Code signed in with the same Claude account has it too.
                On an API key instead, run:
                  claude mcp add --transport http dontcode ${AI_ADDRESS}
  Cursor and other coding tools
                Add a server with that address in the tool's settings.

Remove any old "dontcode" entry that runs "npx dontcode mcp" from .mcp.json or
.cursor/mcp.json.

Bring an app you made elsewhere, from its folder:
  npx dontcode bring [folder]   Sends the folder's code, without its dependencies
                                or secrets files, and Insight rebuilds it as a new
                                app on DontCode. Your browser signs you in the
                                first time.
    --about "<what it is>"      Says what the app is, when its folder does not.
  npx dontcode logout           Ends that sign-in on this computer.

Your app's own code uses this package with its key: DONTCODE_API_KEY, made on
API Keys in your project, and DONTCODE_API_URL.

Every step: https://www.dontcode.co/en/docs/ai-apps
`

const say = (line: string) => process.stdout.write(`${line}\n`)
const fail = (line: string) => {
    process.stderr.write(`${line}\n`)
    process.exitCode = 1
}

async function main(command: string | undefined, rest: string[]) {
    switch (command) {
        case undefined:
        case 'help':
        case '-h':
        case '--help':
            process.stdout.write(CONNECT)
            return
        case 'bring': {
            if (rest.includes('--help') || rest.includes('-h')) {
                process.stdout.write(CONNECT)
                return
            }
            const args = bringArgs(rest)
            if (typeof args === 'string') return fail(args)
            const deps = {
                site: SITE,
                dir: configDir(),
                fetch,
                open: openBrowser,
                say,
                put: putFile,
            }
            process.exitCode = await bring(args.folder, { about: args.about }, deps)
            return
        }
        case 'logout': {
            const ended = await signOut({ site: SITE, dir: configDir(), fetch })
            say(
                ended
                    ? 'Signed out of DontCode on this computer.'
                    : 'Not signed in on this computer.'
            )
            return
        }
        case 'mcp':
            // A tool that launched the old server reads stdout as its protocol, so the words go to
            // stderr, where it shows them, and the run fails.
            process.stderr.write(CONNECT)
            process.exitCode = 1
            return
        default:
            process.stderr.write(CONNECT)
            process.exitCode = 1
    }
}

main(process.argv[2], process.argv.slice(3)).catch((e: unknown) =>
    fail(e instanceof Error ? e.message : 'Something went wrong. Run the command again.')
)
