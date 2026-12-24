import { TransportStatus } from '@tezos-x/octez.connect-types'
import { ExposedPromise } from '@tezos-x/octez.connect-utils'
import { DAppClient } from '../../src/dapp-client/DAppClient'

// The UI and WalletConnect layers are not under test and are heavy to load.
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

describe('DAppClient removePeer() / removeAllPeers()', () => {
  const walletA = { senderId: 'sender-A', publicKey: 'pk-A', version: '3' } as any
  const walletB = { senderId: 'sender-B', publicKey: 'pk-B', version: '3' } as any

  let client: DAppClient
  // What happened, in order
  let events: string[]
  let send: jest.SpyInstance
  let transport: Record<string, jest.Mock | string>

  beforeEach(() => {
    client = new DAppClient({ name: 'test-dapp', disableDefaultEvents: true })
    events = []
    transport = {
      connectionStatus: TransportStatus.CONNECTED,
      getPeers: jest.fn().mockResolvedValue([walletA, walletB]),
      removePeer: jest.fn(async (peer: any) => {
        events.push(`removed ${peer.publicKey}`)
      }),
      removeAllPeers: jest.fn(async () => {
        events.push('removed all')
      }),
      disconnect: jest.fn(async () => {
        events.push('transport disconnected')
      })
    }
    jest.spyOn(client as any, 'transport', 'get').mockReturnValue(Promise.resolve(transport))
    jest.spyOn(client as any, 'removeAccountsForPeers').mockImplementation(async (peers: any) => {
      events.push(`accounts removed: ${peers.map((p: any) => p.senderId).join(',')}`)
    })

    // Takes a few turns, so a removal that does not wait for it is recorded first
    send = jest.spyOn(client as any, 'sendDisconnectToPeer').mockImplementation(async (peer) => {
      for (let i = 0; i < 20; i++) {
        await Promise.resolve()
      }
      events.push(`told ${(peer as any).publicKey}`)
    })
  })

  afterEach(async () => {
    jest.useRealTimers()
    jest.restoreAllMocks()
    await client.destroy()
  })

  it('removePeer tells the wallet first, then removes it', async () => {
    await client.removePeer(walletA, true)

    expect(events).toEqual(['told pk-A', 'removed pk-A', 'accounts removed: sender-A'])
  })

  it('neither method tells the wallet by default', async () => {
    await client.removePeer(walletA)
    await client.removeAllPeers()

    expect(send).not.toHaveBeenCalled()
  })

  it('removePeer still removes the wallet when the send fails, then reports the failure', async () => {
    send.mockImplementation(async () => {
      events.push('send failed')
      throw new Error('relay down')
    })

    await expect(client.removePeer(walletA, true)).rejects.toThrow('relay down')

    expect(events).toEqual(['send failed', 'removed pk-A', 'accounts removed: sender-A'])
  })

  it('removePeer still removes the wallet when the send never finishes', async () => {
    jest.useFakeTimers()
    send.mockReturnValue(new Promise(() => {}))

    let settled = false
    const result = client.removePeer(walletA, true).finally(() => {
      settled = true
    })
    await jest.advanceTimersByTimeAsync(4999)
    expect(events).toEqual([])

    await jest.advanceTimersByTimeAsync(1)
    expect(events).toEqual(['removed pk-A', 'accounts removed: sender-A'])
    expect(settled).toBe(true)
    await expect(result).resolves.toBeUndefined()
  })

  it('removeAllPeers tells every wallet first, then removes them', async () => {
    await client.removeAllPeers(true)

    expect(events).toEqual([
      'told pk-A',
      'told pk-B',
      'removed all',
      'accounts removed: sender-A,sender-B'
    ])
  })

  it('removeAllPeers: one failing wallet does not stop the others', async () => {
    const tell = send.getMockImplementation()!
    send.mockImplementation(async (peer: any) => {
      if (peer === walletA) {
        throw new Error('relay down')
      }

      return tell(peer)
    })

    await expect(client.removeAllPeers(true)).rejects.toThrow('relay down')

    expect(events).toEqual(['told pk-B', 'removed all', 'accounts removed: sender-A,sender-B'])
  })

  it('removeAllPeers settles when a send never finishes', async () => {
    jest.useFakeTimers()
    const tell = send.getMockImplementation()!
    send.mockImplementation(async (peer: any) =>
      peer === walletA ? tell(peer) : new Promise(() => {})
    )

    let settled = false
    const result = client.removeAllPeers(true).finally(() => {
      settled = true
    })
    await jest.advanceTimersByTimeAsync(5000)

    expect(events).toEqual(['told pk-A', 'removed all', 'accounts removed: sender-A,sender-B'])
    expect(settled).toBe(true)
    await expect(result).resolves.toBeUndefined()
  })

  it('disconnect() finishes when a send never finishes', async () => {
    ;(client as any)._transport = ExposedPromise.resolve(transport)
    jest.spyOn(client as any, 'clearActiveAccount').mockResolvedValue(undefined)
    jest.spyOn(client as any, 'dropTransports').mockResolvedValue(undefined)
    jest.spyOn(client as any, 'setTransport').mockResolvedValue(undefined)
    jest.useFakeTimers()
    send.mockReturnValue(new Promise(() => {}))

    let settled = false
    const result = client.disconnect().finally(() => {
      settled = true
    })
    await jest.advanceTimersByTimeAsync(5000)

    expect(events).toEqual([
      'removed all',
      'accounts removed: sender-A,sender-B',
      'transport disconnected'
    ])
    expect(settled).toBe(true)
    await expect(result).resolves.toBeUndefined()
  })

  it('disconnect() still clears the account and closes the transport when a send fails', async () => {
    ;(client as any)._transport = ExposedPromise.resolve(transport)
    const clearActiveAccount = jest
      .spyOn(client as any, 'clearActiveAccount')
      .mockResolvedValue(undefined)
    jest.spyOn(client as any, 'dropTransports').mockResolvedValue(undefined)
    jest.spyOn(client as any, 'setTransport').mockResolvedValue(undefined)
    send.mockRejectedValue(new Error('relay down'))

    await expect(client.disconnect()).resolves.toBeUndefined()

    expect(clearActiveAccount).toHaveBeenCalled()
    expect(events).toEqual([
      'removed all',
      'accounts removed: sender-A,sender-B',
      'transport disconnected'
    ])
  })
})
