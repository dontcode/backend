import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { describe, it } from 'node:test'

/**
 * The `dontcode` command after its own server and browser sign-in went (0.2.23;
 * the editor's docs/plans/one-ai-apps-server.md, step 6): every command says how
 * DontCode connects now, and `mcp` says it on stderr and fails, so a tool still
 * launching the old server shows why instead of reading words as its protocol.
 */
const run = (...args) =>
    spawnSync(process.execPath, ['dist/cli.js', ...args], { encoding: 'utf8', env: {} })

const ADDRESS = 'https://www.dontcode.co/ai'

describe('the dontcode command', () => {
    it('says how to connect, through Claude or by the address, and how app code connects', () => {
        const { status, stdout } = run()
        assert.equal(status, 0)
        assert.match(stdout, /Add DontCode in Claude/)
        assert.match(stdout, /Claude Code signed in with the same Claude account has it too/)
        assert.ok(stdout.includes(`claude mcp add --transport http dontcode ${ADDRESS}`))
        assert.match(stdout, /Cursor and other coding tools/)
        assert.match(stdout, /DONTCODE_API_KEY, made on\s+API Keys/)
        assert.ok(stdout.includes('https://www.dontcode.co/en/docs/ai-apps'))
        assert.doesNotMatch(stdout, /auth_login|dontcode login/)
    })

    it('answers the old server on stderr and fails, with nothing on stdout', () => {
        const { status, stdout, stderr } = run('mcp')
        assert.equal(status, 1)
        assert.equal(stdout, '')
        assert.ok(stderr.includes(ADDRESS))
        assert.match(stderr, /Remove any old "dontcode" entry/)
    })

    it('answers login, logout and status the same way, signing nothing in', () => {
        for (const command of ['login', 'logout', 'status']) {
            const { status, stdout, stderr } = run(command)
            assert.equal(status, 1)
            assert.equal(stdout, '')
            assert.match(stderr, /Signing in with a code from the browser is gone/)
        }
    })
})
