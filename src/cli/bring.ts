/**
 * `dontcode bring [folder]`: an app made elsewhere, brought to DontCode from its folder and
 * rebuilt there as a new app (the editor's docs/plans/doors-from-the-feature-review.md, C1 and
 * decision 8). It does what a coding agent does through DontCode's AI apps server: signs in
 * through the browser the first time (sign-in.ts), zips the folder as upload_code asks (pack.ts),
 * sends it to the private address upload_code gives, then start_app with it as code_upload.
 *
 * Elijah's picks, 2026-12-12: what the app is comes from the folder itself (about.ts), with
 * `--about` to say it instead; code with pages or styles of its own keeps its look and create_app
 * makes the app at once, its link printed and the command done, DontCode telling them when its
 * first build is live; code with none gets designs written, and the command opens the draft in
 * the browser, where they pick one and press Create.
 */
import { aboutFolder } from './about'
import { SignInEnded, callTool, type ToolAnswer } from './ai-server'
import { listFolder, zipFiles, type Listing } from './pack'
import type { Put } from './send'
import { signedIn, type SignInDeps } from './sign-in'
import { rm, stat } from 'node:fs/promises'
import { basename, resolve } from 'node:path'

export interface BringDeps extends SignInDeps {
    put: Put
    call?: typeof callTool
}

/** How often create_app is asked while a draft's code is still coming in (it waits 45 s a call). */
const MAKE_TRIES = 8
/** How many left-out paths a line names; the rest are counted. */
const NAMED = 3

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

export function sizeWords(bytes: number): string {
    if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
}

const named = (paths: readonly string[]) =>
    paths.slice(0, NAMED).join(', ') +
    (paths.length > NAMED ? ` and ${paths.length - NAMED} more` : '')

/** What stays on this computer, and why, a line each. */
export function leftWords(
    listing: Pick<Listing, 'secrets' | 'big' | 'links'>,
    over: string[] = []
) {
    return [
        listing.secrets.length ? `Never sent, as secrets files: ${named(listing.secrets)}.` : '',
        listing.big.length
            ? `Left out, over the 500 MB one app brings: ${named(listing.big)}.`
            : '',
        listing.links.length ? `Left out, as links: ${named(listing.links)}.` : '',
        over.length ? `Left out, past what one zip holds: ${named(over)}.` : '',
    ].filter(Boolean)
}

const str = (v: unknown) => (typeof v === 'string' ? v : '')

export async function bring(
    folder: string,
    opts: { about?: string },
    deps: BringDeps
): Promise<number> {
    const dir = resolve(folder)
    if (!(await stat(dir).catch(() => null))?.isDirectory()) {
        deps.say(`${folder} is not a folder.`)
        return 1
    }
    const name = basename(dir)
    const listing = await listFolder(dir)
    if (listing.files.length === 0) {
        deps.say(`There is nothing in ${name} to send.`)
        return 1
    }

    let kept = await signedIn(deps)
    const call = async (tool: string, args: Record<string, unknown>): Promise<ToolAnswer> => {
        const send = deps.call ?? callTool
        const once = () =>
            send({ site: deps.site, token: kept.accessToken, name: tool, args }, deps.fetch)
        try {
            return await once()
        } catch (e) {
            if (!(e instanceof SignInEnded)) throw e
            kept = await signedIn(deps, true)
            return once()
        }
    }
    /** A tool that stopped: its own words, and the command fails. */
    const stopped = (answer: ToolAnswer) => {
        deps.say(str(answer.data.message) || answer.text || 'DontCode stopped it.')
        return 1
    }

    const packed = await zipFiles(dir, listing.files)
    let uploadId: string
    try {
        deps.say(
            [
                `Sending ${name} to DontCode: ${plural(packed.count, 'file')}, ${sizeWords(packed.size)}.`,
                ...leftWords(listing, packed.over),
            ].join('\n')
        )
        const upload = await call('upload_code', {
            size_bytes: packed.size,
            name: name.slice(0, 100),
        })
        if (upload.status !== 'ok') return stopped(upload)
        uploadId = str(upload.data.upload_id)
        await deps.put(str(upload.data.upload_url), packed.path, packed.size)
    } finally {
        await rm(packed.path, { force: true })
    }

    const started = await call('start_app', {
        idea: opts.about?.trim() || (await aboutFolder(dir, name)),
        code_upload: uploadId,
    })
    if (started.status !== 'ok') return stopped(started)
    const codebase = started.data.codebase as { keys?: unknown } | undefined
    const keys = Array.isArray(codebase?.keys)
        ? codebase.keys.filter((k) => typeof k === 'string')
        : []
    if (keys.length) {
        deps.say(
            `Keys or passwords written into ${named(keys)} were blanked before DontCode kept the code. A key the app needs goes in through DontCode's own settings.`
        )
    }

    const draftId = str(started.data.draft_id)
    const draftUrl = str(started.data.url)
    if (!started.data.site) {
        deps.say(
            `Its code brings no pages of its own, so DontCode is writing designs for it. Pick one in your browser and press Create:\n  ${draftUrl}`
        )
        deps.open(draftUrl)
        return 0
    }
    for (let i = 0; i < MAKE_TRIES; i++) {
        const made = await call('create_app', { draft_id: draftId })
        if (made.status === 'waiting') continue
        if (made.status !== 'ok') return stopped(made)
        const app = str(made.data.name) || name
        deps.say(
            `${app} is made on DontCode. Its first build is bringing your code in now, and DontCode tells you when it is live:\n  ${str(made.data.editorUrl)}`
        )
        return 0
    }
    deps.say(`It is still coming in. Finish in DontCode:\n  ${draftUrl}`)
    return 1
}

/** `bring`'s folder and `--about`, or why they do not read. */
export function bringArgs(args: readonly string[]): { folder: string; about?: string } | string {
    let folder: string | undefined
    let about: string | undefined
    for (let i = 0; i < args.length; i++) {
        const arg = args[i]
        if (arg === '--about') {
            about = args[++i]
            if (!about) return 'Say what the app is after --about.'
        } else if (arg.startsWith('--about=')) about = arg.slice('--about='.length)
        else if (arg.startsWith('-')) return `dontcode bring does not take ${arg}.`
        else if (folder === undefined) folder = arg
        else return 'Bring one folder at a time.'
    }
    return { folder: folder ?? '.', ...(about ? { about } : {}) }
}
