/**
 * What a folder's app is, in a line for start_app's `idea`, read from the folder itself (Elijah,
 * 2026-12-12: "Read the folder"): its package.json's description, else its pyproject.toml's, else
 * its README's title and first paragraph, else that it is to be rebuilt as it is. Insight reads
 * the code whole either way; this is only what the draft is called by until it does.
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

/** start_app takes up to this many characters of an idea. */
const MAX_IDEA = 2000

async function read(dir: string, name: string): Promise<string | null> {
    return readFile(join(dir, name), 'utf8').catch(() => null)
}

/** A README's line as words: links as their text, code, emphasis and HTML taken off. */
const plain = (line: string) =>
    line
        .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/<[^>]+>/g, '')
        .replace(/[`*_~]/g, '')
        .replace(/\s+/g, ' ')
        .trim()

/** A README's title and first paragraph of words, past badges, pictures and code. */
export function readmeLine(readme: string): string {
    let title = ''
    const paragraph: string[] = []
    let fenced = false
    for (const raw of readme.replace(/^---\n[\s\S]*?\n---\n/, '').split('\n')) {
        const line = raw.trim()
        if (line.startsWith('```')) {
            fenced = !fenced
            continue
        }
        if (fenced) continue
        if (!line) {
            if (paragraph.length) break
            continue
        }
        const heading = /^#{1,6}\s+(.*)$/.exec(line)
        if (heading) {
            if (paragraph.length) break
            if (!title) title = plain(heading[1])
            continue
        }
        if (/^(<|!\[|\[!\[|[-=]{3,}|\||>)/.test(line)) continue
        const words = plain(line)
        if (words) paragraph.push(words)
    }
    const body = paragraph.join(' ')
    return title && body ? `${title}: ${body}` : title || body
}

export async function aboutFolder(dir: string, name: string): Promise<string> {
    const lines: (() => Promise<string>)[] = [
        async () => {
            const pkg = await read(dir, 'package.json')
            try {
                const description = pkg
                    ? (JSON.parse(pkg) as { description?: unknown }).description
                    : ''
                return typeof description === 'string' ? description.trim() : ''
            } catch {
                return ''
            }
        },
        async () => {
            const toml = await read(dir, 'pyproject.toml')
            return toml
                ? (/^description\s*=\s*["']([^"'\n]+)["']/m.exec(toml)?.[1] ?? '').trim()
                : ''
        },
        async () => {
            for (const file of ['README.md', 'readme.md', 'Readme.md', 'README', 'README.txt']) {
                const readme = await read(dir, file)
                if (readme) return readmeLine(readme)
            }
            return ''
        },
    ]
    for (const line of lines) {
        const words = await line()
        if (words) return words.slice(0, MAX_IDEA)
    }
    return `Rebuild ${name} on DontCode as it is.`
}
