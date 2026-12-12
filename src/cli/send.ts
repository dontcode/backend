/**
 * The zip sent to the private address upload_code gave: a PUT of exactly its bytes with its
 * length and no other header (the address is signed for that one size), streamed from disk so a
 * large zip is never held whole. Node's own request, since fetch cannot send a file's length with
 * a stream.
 */
import { createReadStream } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'

export type Put = (url: string, file: string, size: number) => Promise<void>

export const putFile: Put = (url, file, size) =>
    new Promise((done, failed) => {
        const target = new URL(url)
        const send = target.protocol === 'http:' ? httpRequest : httpsRequest
        const req = send(
            target,
            { method: 'PUT', headers: { 'Content-Length': String(size) } },
            (res) => {
                res.resume()
                res.on('end', () =>
                    res.statusCode && res.statusCode >= 200 && res.statusCode < 300
                        ? done()
                        : failed(
                              new Error(
                                  `The code did not reach DontCode (${res.statusCode}). Run the command again.`
                              )
                          )
                )
            }
        )
        req.on('error', () =>
            failed(
                new Error('The code did not reach DontCode. Check the connection and run it again.')
            )
        )
        createReadStream(file).on('error', failed).pipe(req)
    })
