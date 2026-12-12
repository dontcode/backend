import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { describe, it } from 'node:test'

/**
 * The `dontcode` command after its own server and sign-in by a code went (0.2.23;
 * the editor's docs/plans/one-ai-apps-server.md, step 6): every command says how
 * DontCode connects now, and `mcp` says it on stderr and fails, so a tool still
 * launching the old server shows why instead of reading words as its protocol.
 * `bring` and `logout` came in 0.2.25 (the editor's
 * docs/plans/doors-from-the-feature-review.md, C1; tests/bring.test.mjs).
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

    it('says how to bring an app made elsewhere, and how to end that sign-in', () => {
        const { status, stdout } = run('--help')
        assert.equal(status, 0)
        assert.match(stdout, /npx dontcode bring \[folder\]/)
        assert.match(stdout, /without its dependencies\s+or secrets files/)
        assert.match(stdout, /Your browser signs you in the\s+first time/)
        assert.match(stdout, /--about "<what it is>"/)
        assert.match(stdout, /npx dontcode logout\s+Ends that sign-in on this computer/)
        assert.equal(run('bring', '--help').stdout, stdout)
    })

    it('refuses what bring does not take, before signing anything in', () => {
        const odd = run('bring', '--yes')
        assert.equal(odd.status, 1)
        assert.equal(odd.stderr, 'dontcode bring does not take --yes.\n')
        const gone = run('bring', '/nowhere/at/all')
        assert.equal(gone.status, 1)
        assert.equal(gone.stdout, '/nowhere/at/all is not a folder.\n')
    })

    it('answers the old server on stderr and fails, with nothing on stdout', () => {
        const { status, stdout, stderr } = run('mcp')
        assert.equal(status, 1)
        assert.equal(stdout, '')
        assert.ok(stderr.includes(ADDRESS))
        assert.match(stderr, /Remove any old "dontcode" entry/)
    })

    it('answers login, status and any other command with the way in, signing nothing in', () => {
        for (const command of ['login', 'status', 'connect']) {
            const { status, stdout, stderr } = run(command)
            assert.equal(status, 1)
            assert.equal(stdout, '')
            assert.ok(stderr.includes(ADDRESS))
            assert.match(stderr, /npx dontcode bring/)
        }
    })
})
