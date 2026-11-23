/**
 * `dontcode/browser`: what runs in your visitor's browser, never your API key.
 * Each helper takes what your server got from the gateway (a widget config, a
 * payment intent, a realtime token) and does the browser's half.
 */
export { renderBotCheck } from './bot-check'
export type { BotCheck, BotCheckCallbacks } from './bot-check'
export type { BotCheckWidget } from '../types'
export { RealtimeConnection, RealtimeError, connectRealtime } from './realtime'
export type {
    ConnectRealtimeOptions,
    RealtimeErrorCode,
    RealtimeHandler,
    RealtimeMessage,
} from './realtime'
export { PaymentWindowError, pay, renderPayPal } from './checkout'
export type { CheckoutOrder, PayPalCallbacks, PayPalOrder } from './checkout'
