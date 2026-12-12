/**
 * An address opened in the person's own browser, as the system opens a link. The command always
 * says the address too, for a computer with no browser to open (a server, a container).
 */
import { spawn } from 'node:child_process'

export function openBrowser(url: string, platform: NodeJS.Platform = process.platform): void {
    // Only an address of the web: nothing else is ever handed to the system to open
    if (!/^https?:\/\//i.test(url)) return
    const [command, args] =
        platform === 'darwin'
            ? ['open', [url]]
            : platform === 'win32'
              ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
              : ['xdg-open', [url]]
    try {
        const child = spawn(command, args, { stdio: 'ignore', detached: true })
        child.on('error', () => {})
        child.unref()
    } catch {
        // The address is on screen
    }
}
