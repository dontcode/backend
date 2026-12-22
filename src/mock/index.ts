/**
 * Local mock of the DontCode v1 gateway for offline development and tests, or run `npx
 * dontcode-mock`.
 *
 * ```ts
 * import { startMockServer } from 'dontcode/mock'
 * import { dontcode } from 'dontcode'
 *
 * const mock = await startMockServer({ dataDir: null }) // ephemeral
 * const client = dontcode({ baseUrl: mock.url, apiKey: 'dc_test' })
 * await mock.close()
 * ```
 */
export { startMockServer } from './server'
export type { MockServer, MockServerOptions } from './server'
