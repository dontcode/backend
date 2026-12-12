/**
 * A folder zipped as a coding agent zips it for DontCode's upload_code (the editor's
 * lib/connector/mcp/server.ts): the code as it is in the folder, without its dependencies, build
 * caches or secrets files. In a git repository that is what git keeps (`git ls-files -co
 * --exclude-standard`, so .gitignore decides); in any other folder, a walk that leaves out the
 * folders dependencies live in. Either way nothing hidden goes (.env, .git, .next: DontCode never
 * reads a hidden path), no secrets file (a private key, a certificate, a cloud credentials file),
 * no link (it can point anywhere on the computer), and no file one app could never bring in.
 *
 * The zip is written to a temporary file a file at a time, never held whole: small files are
 * deflated, large and already-packed ones stored as they are. DontCode blanks any key still
 * written into the code before it keeps it, and its own caps decide what comes in.
 */
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, open, readFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { deflateRawSync } from 'node:zlib'

/** The most one file can be and still come in: DontCode brings at most 500 MB of one app. */
export const MAX_FILE_BYTES = 500 * 1024 * 1024
/** What one zip without its 64-bit records holds, with room for its own records. */
export const MAX_ZIP_BYTES = 4 * 1024 * 1024 * 1024 - 64 * 1024 * 1024
/** The most files one such zip lists. */
export const MAX_FILES = 65_535
/** Files up to this are read whole and deflated; larger ones are stored as they are. */
const DEFLATE_UP_TO = 16 * 1024 * 1024

/** Where dependencies live, never the app's own code: left out of a folder that is no repository. */
const DEPENDENCY_FOLDERS = new Set([
    'node_modules',
    'bower_components',
    'jspm_packages',
    '__pycache__',
    'venv',
    'site-packages',
    'Pods',
])

/** Secrets files: keys, certificates and cloud credentials, never sent (a .env is hidden too). */
const SECRET_FILE =
    /(^|\/)(\.env(\..*)?|[^/]*\.(pem|key|p8|p12|pfx|jks|keystore)|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|credentials\.json|service[-_]?account[^/]*\.json)$/i

/** Already packed: stored as they are, so zipping a folder of photos stays quick. */
const STORED = /\.(png|jpe?g|webp|gif|avif|heic|mp4|mov|webm|zip|gz|tgz|br|woff2?|pdf)$/i

export interface Listing {
    /** Paths in the folder, with `/`, in the order they go into the zip. */
    files: string[]
    /** Whether git listed them, so .gitignore decided. */
    git: boolean
    /** Secrets files, never sent. */
    secrets: string[]
    /** Files too big to ever come in. */
    big: string[]
    /** Links, which are not followed. */
    links: string[]
}

const hidden = (path: string) => path.split('/').some((part) => part.startsWith('.'))

/** The files git keeps in a folder: tracked, and new ones .gitignore does not leave out. */
function gitFiles(dir: string): string[] | null {
    const run = spawnSync('git', ['-C', dir, 'ls-files', '-co', '--exclude-standard', '-z'], {
        encoding: 'utf8',
        maxBuffer: 256 * 1024 * 1024,
    })
    if (run.error || run.status !== 0) return null
    return run.stdout.split('\0').filter(Boolean)
}

/**
 * Every file under a folder, its hidden and dependency folders left out. Hidden files are listed,
 * so a .env is named as never sent rather than passed over unseen.
 */
async function walk(dir: string, prefix = ''): Promise<string[]> {
    const out: string[] = []
    const entries = await readdir(join(dir, prefix), { withFileTypes: true })
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        const path = prefix ? `${prefix}/${entry.name}` : entry.name
        if (entry.isDirectory()) {
            if (!entry.name.startsWith('.') && !DEPENDENCY_FOLDERS.has(entry.name)) {
                out.push(...(await walk(dir, path)))
            }
        } else out.push(path)
    }
    return out
}

/** What of a folder goes into its zip, and what stays out and why. */
export async function listFolder(
    dir: string,
    listGit: (dir: string) => string[] | null = gitFiles
): Promise<Listing> {
    const listed = listGit(dir)
    const paths = (listed ?? (await walk(dir))).map((p) => p.split(sep).join('/'))
    const out: Listing = { files: [], git: listed !== null, secrets: [], big: [], links: [] }
    for (const path of [...new Set(paths)].sort((a, b) => a.localeCompare(b))) {
        if (SECRET_FILE.test(path)) {
            out.secrets.push(path)
            continue
        }
        if (hidden(path)) continue
        // A file git still tracks but that is gone from the folder, or a folder (a submodule)
        const stat = await lstat(join(dir, path)).catch(() => null)
        if (!stat) continue
        if (stat.isSymbolicLink()) out.links.push(path)
        else if (!stat.isFile()) continue
        else if (stat.size > MAX_FILE_BYTES) out.big.push(path)
        else out.files.push(path)
    }
    return out
}

const CRC_TABLE = (() => {
    const table = new Uint32Array(256)
    for (let n = 0; n < 256; n++) {
        let c = n
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
        table[n] = c >>> 0
    }
    return table
})()

/** CRC-32 as a zip keeps it, carried on from `crc` over more bytes. */
export function crc32(bytes: Uint8Array, crc = 0): number {
    let c = ~crc >>> 0
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8)
    return ~c >>> 0
}

/** A file's time as a zip keeps it (MS-DOS date and time, local, two-second steps). */
function dosTime(date: Date): { time: number; date: number } {
    const year = Math.max(1980, Math.min(2107, date.getFullYear()))
    return {
        time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
        date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
    }
}

interface Entry {
    name: Buffer
    method: number
    crc: number
    packed: number
    size: number
    time: { time: number; date: number }
    offset: number
}

/** Names are UTF-8 (general purpose bit 11), so a Korean file name stays itself. */
const UTF8_NAMES = 0x0800

function localHeader(e: Entry): Buffer {
    const h = Buffer.alloc(30)
    h.writeUInt32LE(0x04034b50, 0)
    h.writeUInt16LE(20, 4)
    h.writeUInt16LE(UTF8_NAMES, 6)
    h.writeUInt16LE(e.method, 8)
    h.writeUInt16LE(e.time.time, 10)
    h.writeUInt16LE(e.time.date, 12)
    h.writeUInt32LE(e.crc, 14)
    h.writeUInt32LE(e.packed, 18)
    h.writeUInt32LE(e.size, 22)
    h.writeUInt16LE(e.name.length, 26)
    h.writeUInt16LE(0, 28)
    return Buffer.concat([h, e.name])
}

function centralHeader(e: Entry): Buffer {
    const h = Buffer.alloc(46)
    h.writeUInt32LE(0x02014b50, 0)
    h.writeUInt16LE(20, 4)
    h.writeUInt16LE(20, 6)
    h.writeUInt16LE(UTF8_NAMES, 8)
    h.writeUInt16LE(e.method, 10)
    h.writeUInt16LE(e.time.time, 12)
    h.writeUInt16LE(e.time.date, 14)
    h.writeUInt32LE(e.crc, 16)
    h.writeUInt32LE(e.packed, 20)
    h.writeUInt32LE(e.size, 24)
    h.writeUInt16LE(e.name.length, 28)
    h.writeUInt32LE(e.offset, 42)
    return Buffer.concat([h, e.name])
}

export interface Packed {
    /** The zip, in the computer's temporary folder: delete it once sent. */
    path: string
    size: number
    /** The files in it. */
    count: number
    /** Files that did not fit in one zip. */
    over: string[]
}

/** A folder's listed files as one zip in the temporary folder. */
export async function zipFiles(
    dir: string,
    files: readonly string[],
    into: string = join(tmpdir(), `dontcode-bring-${randomBytes(6).toString('hex')}.zip`)
): Promise<Packed> {
    const out = await open(into, 'wx', 0o600)
    const entries: Entry[] = []
    const over: string[] = []
    let offset = 0
    const write = async (bytes: Uint8Array) => {
        await out.write(bytes, 0, bytes.length, offset)
        offset += bytes.length
    }
    try {
        for (const path of files) {
            const full = join(dir, path)
            const stat = await lstat(full).catch(() => null)
            if (!stat?.isFile()) continue
            const name = Buffer.from(path, 'utf8')
            const room = MAX_ZIP_BYTES - offset - 46 * (entries.length + 1) - 22
            if (entries.length >= MAX_FILES || stat.size + 30 + name.length * 2 > room) {
                over.push(path)
                continue
            }
            const time = dosTime(stat.mtime)
            if (stat.size <= DEFLATE_UP_TO) {
                const bytes = await readFile(full)
                const deflated = STORED.test(path) ? null : deflateRawSync(bytes, { level: 6 })
                const packed = deflated && deflated.length < bytes.length ? deflated : bytes
                const entry: Entry = {
                    name,
                    method: packed === bytes ? 0 : 8,
                    crc: crc32(bytes),
                    packed: packed.length,
                    size: bytes.length,
                    time,
                    offset,
                }
                await write(localHeader(entry))
                await write(packed)
                entries.push(entry)
                continue
            }
            // A large file: its checksum read first, then copied in as it is, a piece at a time,
            // both times the length it had when listed
            const piece = () => createReadStream(full, { start: 0, end: stat.size - 1 })
            let crc = 0
            for await (const chunk of piece()) crc = crc32(chunk as Buffer, crc)
            const entry: Entry = {
                name,
                method: 0,
                crc,
                packed: stat.size,
                size: stat.size,
                time,
                offset,
            }
            await write(localHeader(entry))
            for await (const chunk of piece()) await write(chunk as Buffer)
            entries.push(entry)
        }
        const start = offset
        for (const entry of entries) await write(centralHeader(entry))
        const end = Buffer.alloc(22)
        end.writeUInt32LE(0x06054b50, 0)
        end.writeUInt16LE(entries.length, 8)
        end.writeUInt16LE(entries.length, 10)
        end.writeUInt32LE(offset - start, 12)
        end.writeUInt32LE(start, 16)
        await write(end)
    } finally {
        await out.close()
    }
    return { path: into, size: offset, count: entries.length, over }
}
