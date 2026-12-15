// Reply correlation and active-session scoping of the WalletConnect client.

import { SessionTypes } from '@walletconnect/types'
import { BeaconMessageType, NetworkType, SigningType } from '@tezos-x/octez.connect-types'
import { WalletConnectCommunicationClient } from '../../src/communication-client/WalletConnectCommunicationClient'

jest.mock('@tezos-x/octez.connect-core', () => {
  const actual = jest.requireActual('@tezos-x/octez.connect-core')
  return {
    ...actual,
    Logger: jest.fn().mockImplementation(() => ({
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
      log: jest.fn(),
      time: jest.fn()
    })),
    WCStorage: jest.fn().mockImplementation(() => ({
      onMessageHandler: undefined,
      onErrorHandler: undefined,
      backup: jest.fn(),
      resetState: jest.fn(),
      notify: jest.fn()
    })),
    Serializer: jest.fn().mockImplementation(() => ({
      serialize: jest.fn((x) => Promise.resolve(JSON.stringify(x))),
      deserialize: jest.fn((x) => Promise.resolve(JSON.parse(x)))
    }))
  }
})
jest.mock('@walletconnect/sign-client', () => ({ init: jest.fn() }))
jest.mock('@walletconnect/utils', () => ({ getSdkError: jest.fn((code: string) => ({ code })) }))
jest.mock('@tezos-x/octez.connect-utils', () => ({
  generateGUID: jest.fn().mockResolvedValue('guid'),
  getAddressFromPublicKey: jest.fn((k: string) => Promise.resolve(`addr_of_${k}`)),
  isPublicKeySC: jest.fn((v: string) => typeof v === 'string' && v.startsWith('edpk'))
}))

const wcOptions = { network: NetworkType.MAINNET, opts: {} as any }
const isLeader = jest.fn().mockResolvedValue(true)

function makeSession(topic: string, account = 'tz1active'): SessionTypes.Struct {
  return {
    topic,
    pairingTopic: `${topic}-pairing`,
    namespaces: {
      tezos: {
        accounts: [`tezos:mainnet:${account}`],
        methods: ['tezos_getAccounts', 'tezos_send', 'tezos_sign'],
        events: []
      }
    },
    peer: { publicKey: 'peer', metadata: { name: 'Wallet', icons: [], description: '', url: '' } },
    sessionProperties: {}
  } as unknown as SessionTypes.Struct
}

const deferred = <T>() => {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const flush = () => new Promise((r) => setTimeout(r, 0))

async function setup() {
  const client = new WalletConnectCommunicationClient(wcOptions, isLeader)
  const session = makeSession('topic-active')
  ;(client as any).session = session
  ;(client as any).activeAccountOrPbk = 'tz1active'
  ;(client as any).activeNetwork = 'mainnet'
  jest.spyOn(client as any, 'checkAndExtendSession').mockResolvedValue(undefined)
  jest.spyOn(client as any, 'checkWalletReadiness').mockResolvedValue(undefined)

  const received: any[] = []
  await client.listenForEncryptedMessage('listener', (m) => {
    received.push(JSON.parse(m))
  })

  const wcRequests: Array<{ method: string; d: ReturnType<typeof deferred<any>> }> = []
  const request = jest.fn((args: any) => {
    const d = deferred<any>()
    wcRequests.push({ method: args.request.method, d })
    return d.promise
  })
  jest.spyOn(client as any, 'getSignClient').mockResolvedValue({ request })

  return { client, session, received, wcRequests }
}

const opRequest = (id: string) =>
  JSON.stringify({
    id,
    version: '4',
    senderId: 'dapp',
    message: {
      blockchainIdentifier: 'tezos',
      type: BeaconMessageType.BlockchainRequest,
      accountId: 'a',
      blockchainData: {
        type: 'operation_request',
        operationDetails: [{ kind: 'transaction' }],
        network: 'tezos:NetXdQprcVkpaWU',
        sourceAddress: 'tz1active'
      }
    }
  })

const signRequest = (id: string) =>
  JSON.stringify({
    id,
    version: '4',
    senderId: 'dapp',
    message: {
      blockchainIdentifier: 'tezos',
      type: BeaconMessageType.BlockchainRequest,
      accountId: 'a',
      blockchainData: {
        type: 'sign_payload_request',
        signingType: SigningType.RAW,
        payload: 'abcd',
        network: 'tezos:NetXdQprcVkpaWU',
        sourceAddress: 'tz1active'
      }
    }
  })

describe('reply correlation with several open requests', () => {
  beforeEach(() => jest.clearAllMocks())

  it('answers out-of-order operation replies with their own request ids', async () => {
    const { client, received, wcRequests } = await setup()

    await client.sendMessage(opRequest('req-A'))
    await client.sendMessage(opRequest('req-B'))
    await flush()
    expect(wcRequests).toHaveLength(2)

    // the wallet answers B first, then A
    wcRequests[1].d.resolve({ operationHash: 'ophash-B' })
    await flush()
    wcRequests[0].d.resolve({ operationHash: 'ophash-A' })
    await flush()

    const byId = Object.fromEntries(
      received.map((m) => [m.id, m.message.blockchainData.transactionHash])
    )
    expect(byId).toEqual({ 'req-A': 'ophash-A', 'req-B': 'ophash-B' })
    expect((client as any).messageIds).toEqual([])
  })

  it('answers out-of-order errors and mixed replies with their own request ids', async () => {
    const { client, received, wcRequests } = await setup()

    await client.sendMessage(signRequest('req-S'))
    await client.sendMessage(opRequest('req-O'))
    await flush()

    // the operation fails first, the signature succeeds afterwards
    wcRequests[1].d.reject(new Error('User rejected'))
    await flush()
    wcRequests[0].d.resolve({ signature: 'sig-S' })
    await flush()

    const byId = Object.fromEntries(received.map((m) => [m.id, m.message]))
    expect(byId['req-O'].type).toBe(BeaconMessageType.Error)
    expect(byId['req-S'].type).toBe(BeaconMessageType.BlockchainResponse)
    expect(byId['req-S'].blockchainData.signature).toBe('sig-S')
    expect((client as any).messageIds).toEqual([])
  })

  it('still answers in-order replies correctly', async () => {
    const { client, received, wcRequests } = await setup()

    await client.sendMessage(opRequest('req-1'))
    await client.sendMessage(opRequest('req-2'))
    await flush()

    wcRequests[0].d.resolve({ operationHash: 'ophash-1' })
    await flush()
    wcRequests[1].d.resolve({ operationHash: 'ophash-2' })
    await flush()

    expect(received.map((m) => [m.id, m.message.blockchainData.transactionHash])).toEqual([
      ['req-1', 'ophash-1'],
      ['req-2', 'ophash-2']
    ])
  })

  it('answers a single request with its id', async () => {
    const { client, received, wcRequests } = await setup()

    await client.sendMessage(signRequest('only'))
    await flush()
    wcRequests[0].d.resolve({ signature: 'sig' })
    await flush()

    expect(received).toHaveLength(1)
    expect(received[0].id).toBe('only')
  })
})

describe('session events are scoped to the active session', () => {
  beforeEach(() => jest.clearAllMocks())

  function subscribe(client: WalletConnectCommunicationClient, sessions: Record<string, any>) {
    const handlers: Record<string, (event: any) => void> = {}
    const signClient: any = {
      core: { relayer: {}, pairing: { events: { on: jest.fn() }, disconnect: jest.fn() } },
      session: { get: jest.fn((topic: string) => sessions[topic]) },
      on: jest.fn((name: string, handler: (e: any) => void) => {
        handlers[name] = handler
      })
    }
    ;(client as any).subscribeToSessionEvents(signClient)
    return { handlers, signClient }
  }

  const updateEvent = (topic: string) => ({
    topic,
    params: { namespaces: { tezos: { accounts: ['tezos:mainnet:edpkOther'] } } }
  })

  it('drops session_update from a topic that is not the active session', async () => {
    const { client, session, received } = await setup()
    const stale = makeSession('topic-stale', 'edpkOther')
    const { handlers } = subscribe(client, { 'topic-active': session, 'topic-stale': stale })
    const updateActiveAccount = jest.spyOn(client as any, 'updateActiveAccount')

    handlers.session_update(updateEvent('topic-stale'))
    await flush()

    expect((client as any).session).toBe(session)
    expect(updateActiveAccount).not.toHaveBeenCalled()
    expect(received).toEqual([])
  })

  it('still applies session_update from the active topic', async () => {
    const { client, session, received } = await setup()
    const { handlers } = subscribe(client, { 'topic-active': session })

    handlers.session_update(updateEvent('topic-active'))
    await flush()

    expect((client as any).session).toBe(session)
    expect(received.some((m) => m.message?.type === BeaconMessageType.ChangeAccountRequest)).toBe(
      true
    )
  })

  it.each(['session_expire', 'session_delete'])(
    '%s for a non-active topic does not disconnect the active session',
    async (eventName) => {
      const { client, session, received } = await setup()
      const { handlers, signClient } = subscribe(client, { 'topic-active': session })
      const disconnect = jest.spyOn(client as any, 'disconnect')

      handlers[eventName]({ topic: 'topic-stale' })
      await flush()

      expect(disconnect).not.toHaveBeenCalled()
      expect(signClient.core.pairing.disconnect).not.toHaveBeenCalled()
      expect((client as any).session).toBe(session)
      expect(received).toEqual([])
    }
  )

  it.each(['session_expire', 'session_delete'])(
    '%s for the active topic still disconnects',
    async (eventName) => {
      const { client, session } = await setup()
      const { handlers } = subscribe(client, { 'topic-active': session })
      const disconnect = jest.spyOn(client as any, 'disconnect').mockResolvedValue(undefined)

      handlers[eventName]({ topic: 'topic-active' })

      expect(disconnect).toHaveBeenCalledTimes(1)
    }
  )
})
