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

  describe('init() after a page reload', () => {
    // Stores an active account, then builds a fresh client over the same
    // storage, as a page reload does.
    const reloadedClient = async (origin?: Origin) => {
      localStorage.clear()
      jest.spyOn(DAppClient.prototype, 'initInternalTransports').mockResolvedValue(undefined)
      const options = { name: 'test-dapp', disableDefaultEvents: true, disableWalletConnect: true }
      if (origin !== undefined) {
        const seed = new DAppClient(options)
        await seed.subscribeToEvent(BeaconEvent.ACTIVE_ACCOUNT_SET, () => undefined)
        await (seed as any).onNewAccount(
          message('permission_response', 'topic-active', await makeAccount('wc-reload')),
          { origin, id: 'dapp-listening-key' }
        )
        // Not destroyed: destroy() clears the stored account.
      }

      // Selecting a transport is stubbed from the start, so loading the stored
      // account in the constructor leaves init() to pick the transport.
      const setTransport = jest
        .spyOn(DAppClient.prototype as any, 'setTransport')
        .mockResolvedValue(undefined)
      const client = new DAppClient(options)
      await (client as any).activeAccountLoaded
      const fake = {
        setPreferredSessionTopic: jest.fn(),
        listenForNewPeer: jest.fn().mockResolvedValue(undefined),
        getPairingRequestInfo: jest.fn().mockResolvedValue({}),
        stopListeningForNewPeers: jest.fn().mockResolvedValue(undefined),
        connectionStatus: 'CONNECTED'
      }
      ;(client as any).walletConnectTransport = fake
      ;(client as any).p2pTransport = {
        connect: jest.fn().mockResolvedValue(undefined),
        listenForNewPeer: jest.fn().mockResolvedValue(undefined),
        getPairingRequestInfo: jest.fn().mockResolvedValue({}),
        stopListeningForNewPeers: jest.fn().mockResolvedValue(undefined)
      }
      ;(client as any).postMessageTransport = {
        connect: jest.fn().mockResolvedValue(undefined),
        listenForNewPeer: jest.fn().mockResolvedValue(undefined),
        getPairingRequestInfo: jest.fn().mockResolvedValue({}),
        stopListeningForNewPeers: jest.fn().mockResolvedValue(undefined)
      }
      setTransport.mockClear()

      return { client, fake, setTransport }
    }

    it('binds the stored WalletConnect account topic before the transport is selected', async () => {
      const { client, fake, setTransport } = await reloadedClient(Origin.WALLETCONNECT)

      await client.init()

      // The constructor also starts init() once the stored account is loaded,
      // so the call may happen more than once; every call carries the same topic.
      expect(fake.setPreferredSessionTopic).toHaveBeenCalled()
      for (const call of fake.setPreferredSessionTopic.mock.calls) {
        expect(call).toEqual(['topic-active'])
      }
      expect(setTransport).toHaveBeenCalledWith(fake)
      expect(fake.setPreferredSessionTopic.mock.invocationCallOrder[0]).toBeLessThan(
        setTransport.mock.invocationCallOrder[0]
      )
    })

    it('does not bind a topic when the stored account is not WalletConnect', async () => {
      const { client, fake, setTransport } = await reloadedClient(Origin.P2P)

      await client.init()

      expect(setTransport).toHaveBeenCalledTimes(1)
      expect(setTransport).not.toHaveBeenCalledWith(fake)
      expect(fake.setPreferredSessionTopic).not.toHaveBeenCalled()
    })

    it('does not bind a topic when no account is stored', async () => {
      const { client, fake } = await reloadedClient(undefined)
      // Without an account init() waits for a new peer instead of restoring.
      void client.init()
      await new Promise((resolve) => setTimeout(resolve, 100))

      expect(await client.getActiveAccount()).toBeUndefined()
      expect(fake.setPreferredSessionTopic).not.toHaveBeenCalled()
    })
  })
})
