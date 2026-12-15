// WalletConnect messages reach handleResponse stamped with the session topic as
// senderId; only the session behind the active account may change it.

import { Origin, StorageKey } from '@tezos-x/octez.connect-types'
import {
  getAddressFromPublicKey,
  getKeypairFromSeed,
  prefixPublicKey,
  toHex
} from '@tezos-x/octez.connect-utils'
import { DAppClient } from '../../src/dapp-client/DAppClient'
import { BeaconEvent } from '../../src/events'

// Same heavy-module mocks as DAppClient.disconnect.test.ts.
jest.mock('@tezos-x/octez.connect-ui', () => ({
  setColorMode: jest.fn(),
  getColorMode: jest.fn().mockReturnValue('light'),
  setDesktopList: jest.fn(),
  setExtensionList: jest.fn(),
  setWebList: jest.fn(),
  setiOSList: jest.fn(),
  getiOSList: jest.fn().mockReturnValue([]),
  getDesktopList: jest.fn().mockReturnValue([]),
  getExtensionList: jest.fn().mockReturnValue([]),
  getWebList: jest.fn().mockReturnValue([]),
  isBrowser: jest.fn().mockReturnValue(true),
  isDesktop: jest.fn().mockReturnValue(false),
  isMobileOS: jest.fn().mockReturnValue(false),
  isIOS: jest.fn().mockReturnValue(false),
  currentOS: jest.fn().mockReturnValue('test'),
  closeToast: jest.fn()
}))
jest.mock('@tezos-x/octez.connect-transport-walletconnect', () => ({
  WalletConnectTransport: class WalletConnectTransport {}
}))
jest.mock('@walletconnect/sign-client', () => ({}))
jest.mock('@walletconnect/types', () => ({}))
jest.mock('@walletconnect/utils', () => ({ getSdkError: jest.fn() }))

const makeAccount = async (seed: string) => {
  const tezos = await getKeypairFromSeed(`${seed}-tezos`)
  const publicKey = prefixPublicKey(toHex(tezos.publicKey))
  return { publicKey, address: await getAddressFromPublicKey(publicKey) }
}

const WC_CONNECTION = { origin: Origin.WALLETCONNECT, id: 'dapp-listening-key' }

const message = (
  type: string,
  senderId: string,
  account?: { publicKey: string; address: string }
) => ({
  id: 'msg-' + Math.random(),
  version: '2',
  senderId,
  type,
  ...(account ? { publicKey: account.publicKey, address: account.address } : {}),
  network: { type: 'mainnet' },
  scopes: ['operation_request', 'sign']
})

const connectedWcDapp = async () => {
  localStorage.clear()
  jest.spyOn(DAppClient.prototype, 'initInternalTransports').mockResolvedValue(undefined)
  const client = new DAppClient({
    name: 'test-dapp',
    disableDefaultEvents: true,
    disableWalletConnect: true
  })
  await client.subscribeToEvent(BeaconEvent.ACTIVE_ACCOUNT_SET, () => undefined)
  const first = await makeAccount('wc-first')
  const second = await makeAccount('wc-second')
  await (client as any).onNewAccount(
    message('permission_response', 'topic-active', first),
    WC_CONNECTION
  )
  const closed = { count: 0 }
  await client.subscribeToEvent(BeaconEvent.CHANNEL_CLOSED, () => {
    closed.count += 1
  })
  const send = (msg: unknown) => (client as any).handleResponse(msg, WC_CONNECTION)
  const activeAddress = async () => (await client.getActiveAccount())?.address

  return { client, first, second, send, closed, activeAddress }
}

describe('DAppClient WalletConnect session checks', () => {
  afterEach(() => jest.restoreAllMocks())

  it('applies "change account" from the active session', async () => {
    const { client, second, send, activeAddress } = await connectedWcDapp()

    await send(message('change_account_request', 'topic-active', second))

    expect(await activeAddress()).toBe(second.address)
    await client.destroy()
  })

  it('ignores "change account" stamped with another session topic', async () => {
    const { client, first, second, send, activeAddress } = await connectedWcDapp()

    await send(message('change_account_request', 'topic-stale', second))

    expect(await activeAddress()).toBe(first.address)
    await client.destroy()
  })

  it('ignores "disconnect" stamped with another session topic', async () => {
    const { client, first, send, closed, activeAddress } = await connectedWcDapp()

    await send(message('disconnect', 'topic-stale'))

    expect(closed.count).toBe(0)
    expect(await activeAddress()).toBe(first.address)
    await client.destroy()
  })

  it('honours "disconnect" from the active session', async () => {
    const { client, send, closed } = await connectedWcDapp()
    // Clearing the active account waits on the live transport, which this
    // offline test does not start: settle it as "none".
    ;(client as any)._transport.resolve(undefined)

    await send(message('disconnect', 'topic-active'))

    expect(closed.count).toBe(1)
    await client.destroy()
  })
})

describe('DAppClient binds WalletConnect session restore to the active account', () => {
  afterEach(() => jest.restoreAllMocks())

  const withFakeTransport = async () => {
    const ctx = await connectedWcDapp()
    const fake = {
      setPreferredSessionTopic: jest.fn(),
      forceUpdate: jest.fn(),
      connectionStatus: 'CONNECTED'
    }
    ;(ctx.client as any).walletConnectTransport = fake
    jest.spyOn(ctx.client as any, 'setTransport').mockResolvedValue(undefined)
    jest.spyOn(ctx.client as any, 'setActivePeer').mockResolvedValue(undefined)
    jest.spyOn(ctx.client as any, 'getPeer').mockResolvedValue(undefined)

    return { ...ctx, fake }
  }

  it('hands the active account session topic to the transport before it is selected', async () => {
    const { client, fake } = await withFakeTransport()
    const account = (await client.getActiveAccount())!

    await client.setActiveAccount(account)

    expect(account.senderId).toBe('topic-active')
    expect(fake.setPreferredSessionTopic).toHaveBeenCalledWith('topic-active')
    await client.destroy()
  })
})
