// Reply correlation and active-session scoping of the WalletConnect client.

import { SessionTypes } from '@walletconnect/types'
import { BeaconMessageType, NetworkType, SigningType } from '@tezos-x/octez.connect-types'
import { WalletConnectCommunicationClient } from '../../src/communication-client/WalletConnectCommunicationClient'

// Read lazily by the mocked logger, so it may be declared after the hoisted mock.
const mockLoggerWarn = jest.fn()

jest.mock('@tezos-x/octez.connect-core', () => {
  const actual = jest.requireActual('@tezos-x/octez.connect-core')
  return {
    ...actual,
    // const enum: not available at runtime under isolated modules
    ClientEvents: { ...(actual.ClientEvents ?? {}), RESET_STATE: 'RESET_STATE' },
    Logger: jest.fn().mockImplementation(() => ({
      warn: (...args: unknown[]) => mockLoggerWarn(...args),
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

describe('session events before the session is restored', () => {
  beforeEach(() => jest.clearAllMocks())

  function subscribeBare(client: WalletConnectCommunicationClient) {
    const handlers: Record<string, (event: any) => void> = {}
    const signClient: any = {
      core: { relayer: {}, pairing: { events: { on: jest.fn() }, disconnect: jest.fn() } },
      session: { get: jest.fn() },
      on: jest.fn((name: string, handler: (e: any) => void) => {
        handlers[name] = handler
      })
    }
    ;(client as any).subscribeToSessionEvents(signClient)
    return handlers
  }

  it.each(['session_expire', 'session_delete'])(
    '%s with no restored session is recorded and resets the state',
    async (eventName) => {
      const client = new WalletConnectCommunicationClient(wcOptions, isLeader)
      const resetState = jest.fn()
      ;(client as any).eventHandlers.set('RESET_STATE', resetState)
      const handlers = subscribeBare(client)

      handlers[eventName]({ topic: 'topic-stored' })
      await flush()

      expect(client.disconnectionEvents.has(eventName)).toBe(true)
      expect(resetState).toHaveBeenCalledTimes(1)
    }
  )

  it.each(['session_expire', 'session_delete'])(
    '%s for the topic being restored is recorded, another topic is ignored',
    async (eventName) => {
      const client = new WalletConnectCommunicationClient(wcOptions, isLeader)
      client.setPreferredSessionTopic('topic-stored')
      const resetState = jest.fn()
      ;(client as any).eventHandlers.set('RESET_STATE', resetState)
      const handlers = subscribeBare(client)

      handlers[eventName]({ topic: 'topic-other' })
      await flush()
      expect(client.disconnectionEvents.size).toBe(0)
      expect(resetState).not.toHaveBeenCalled()

      handlers[eventName]({ topic: 'topic-stored' })
      await flush()
      expect(client.disconnectionEvents.has(eventName)).toBe(true)
      expect(resetState).toHaveBeenCalledTimes(1)
    }
  )

  it('session_update without an active session is still dropped', async () => {
    const client = new WalletConnectCommunicationClient(wcOptions, isLeader)
    const handlers = subscribeBare(client)
    const updateActiveAccount = jest.spyOn(client as any, 'updateActiveAccount')

    handlers.session_update({ topic: 'topic-stored', params: { namespaces: {} } })
    await flush()

    expect(updateActiveAccount).not.toHaveBeenCalled()
  })
})

describe('requests that fail before reaching the wallet', () => {
  beforeEach(() => jest.clearAllMocks())

  it('answers a wrong-account request with its own id and leaves no stale id', async () => {
    const { client, received, wcRequests } = await setup()
    ;(client as any).activeAccountOrPbk = 'tz1other'

    await client.sendMessage(opRequest('req-bad'))
    await flush()

    expect(wcRequests).toHaveLength(0)
    expect(received).toHaveLength(1)
    expect(received[0].id).toBe('req-bad')
    expect(received[0].message.type).toBe(BeaconMessageType.Error)
    expect(received[0].senderId).toBe('topic-active')
    expect((client as any).messageIds).toEqual([])

    // the next request is answered with its own id, not the failed one's
    ;(client as any).activeAccountOrPbk = 'tz1active'
    await client.sendMessage(signRequest('req-good'))
    await flush()
    wcRequests[0].d.resolve({ signature: 'sig' })
    await flush()

    expect(received.map((m) => m.id)).toEqual(['req-bad', 'req-good'])
    expect(received[1].message.type).toBe(BeaconMessageType.BlockchainResponse)
    expect((client as any).messageIds).toEqual([])
  })

  it('answers a sign request that fails validation with an error', async () => {
    const { client, received } = await setup()
    ;(client as any).activeAccountOrPbk = 'tz1other'

    await client.sendMessage(signRequest('req-sign-bad'))
    await flush()

    expect(received.map((m) => [m.id, m.message.type])).toEqual([
      ['req-sign-bad', BeaconMessageType.Error]
    ])
    expect((client as any).messageIds).toEqual([])
  })

  it('answers a request sent without scope with an error', async () => {
    const { client, received } = await setup()
    jest.spyOn(client as any, 'getPermittedMethods').mockReturnValue(['tezos_getAccounts'])

    await client.sendMessage(opRequest('req-scope'))
    await flush()

    expect(received.map((m) => [m.id, m.message.type])).toEqual([
      ['req-scope', BeaconMessageType.Error]
    ])
    expect((client as any).messageIds).toEqual([])
  })

  it('does not answer twice when the wallet already rejected the request', async () => {
    const { client, received, wcRequests } = await setup()

    await client.sendMessage(opRequest('req-once'))
    await flush()
    wcRequests[0].d.reject(new Error('User rejected'))
    await flush()

    expect(received.filter((m) => m.id === 'req-once')).toHaveLength(1)
    expect((client as any).messageIds).toEqual([])
  })

  it('answers a permission request whose session cannot be opened', async () => {
    const { client, received } = await setup()
    jest.spyOn(client as any, 'openSession').mockRejectedValue(new Error('Transport error.'))

    await client.sendMessage(permissionRequest('req-perm'))
    await flush()

    expect(received.map((m) => [m.id, m.message.type])).toEqual([
      ['req-perm', BeaconMessageType.Error]
    ])
    expect((client as any).messageIds).toEqual([])
  })

  it('answers a permission request whose accounts cannot be resolved', async () => {
    const { client, received } = await setup()
    jest.spyOn(client as any, 'openSession').mockResolvedValue(undefined)
    jest
      .spyOn(client as any, 'resolveAccountsFanout')
      .mockRejectedValue(new Error('No account shared by wallet'))

    await client.sendMessage(permissionRequest('req-perm'))
    await flush()

    expect(received.map((m) => [m.id, m.message.type])).toEqual([
      ['req-perm', BeaconMessageType.Error]
    ])
    expect((client as any).messageIds).toEqual([])
  })

  it('gives concurrent permission requests their own ids', async () => {
    const { client, received } = await setup()
    jest.spyOn(client as any, 'openSession').mockResolvedValue(undefined)
    const fanouts = [deferred<any>(), deferred<any>()]
    let call = 0
    jest
      .spyOn(client as any, 'resolveAccountsFanout')
      .mockImplementation(() => fanouts[call++].promise)
    const fanout = {
      'tezos:NetXdQprcVkpaWU': { address: 'tz1active', publicKey: 'edpkactive' }
    }

    await client.sendMessage(permissionRequest('perm-A'))
    await client.sendMessage(permissionRequest('perm-B'))
    await flush()

    // the second request resolves first
    fanouts[1].resolve(fanout)
    await flush()
    fanouts[0].resolve(fanout)
    await flush()

    expect(received.map((m) => [m.id, m.message.type])).toEqual([
      ['perm-B', BeaconMessageType.PermissionResponse],
      ['perm-A', BeaconMessageType.PermissionResponse]
    ])
    expect((client as any).messageIds).toEqual([])
  })
})

const permissionRequest = (id: string) =>
  JSON.stringify({
    id,
    version: '4',
    senderId: 'dapp',
    message: {
      blockchainIdentifier: 'tezos',
      type: BeaconMessageType.PermissionRequest,
      blockchainData: { scopes: [] }
    }
  })

describe('ids of requests that are not replies', () => {
  beforeEach(() => jest.clearAllMocks())

  async function setupInit() {
    const ctx = await setup()
    const realSetTimeout = global.setTimeout
    // the 60s connect-timeout race in init() must not keep the test process alive
    jest.spyOn(global, 'setTimeout').mockImplementation(((fn: any, ms?: number) =>
      ms === 60000 ? 0 : realSetTimeout(fn, ms)) as any)
    const approval = deferred<any>()
    const signClient: any = {
      session: { keys: [] },
      connect: jest.fn().mockResolvedValue({ uri: 'wc:proposaltopic@2', approval: () => approval.promise }),
      core: { pairing: { ping: jest.fn().mockResolvedValue(undefined), getPairings: () => [] } }
    }
    jest.spyOn(ctx.client as any, 'getSignClient').mockResolvedValue(signClient)
    return { ...ctx, approval }
  }

  afterEach(() => jest.restoreAllMocks())

  it('answers a failed session proposal with the id of the permission request that started it', async () => {
    const { client, received, approval } = await setupInit()
    ;(client as any).messageIds = ['perm-1', 'sign-1']
    ;(client as any).permissionRequestIds = ['perm-1']

    await client.init()
    approval.reject(new Error('Proposal rejected by wallet'))
    await flush()
    await flush()

    expect(received.map((m) => [m.id, m.message.type])).toEqual([
      ['perm-1', BeaconMessageType.Error]
    ])
    expect((client as any).messageIds).toEqual(['sign-1'])
  })

  it('uses the permission request id passed to init', async () => {
    const { client, received, approval } = await setupInit()
    ;(client as any).messageIds = ['perm-9', 'sign-1']

    await client.init(false, 'perm-9')
    approval.reject(new Error('Proposal rejected by wallet'))
    await flush()
    await flush()

    expect(received.map((m) => m.id)).toEqual(['perm-9'])
    expect((client as any).messageIds).toEqual(['sign-1'])
  })

  it('does not consume an unrelated request id when no permission request is pending', async () => {
    const { client, received, approval } = await setupInit()
    ;(client as any).messageIds = ['sign-1']

    await client.init()
    approval.reject(new Error('Proposal rejected by wallet'))
    await flush()
    await flush()

    expect(received).toEqual([])
    expect((client as any).messageIds).toEqual(['sign-1'])
  })

  it('closeActiveSession sends a Disconnect with a fresh id and keeps pending request ids', async () => {
    const { client, received } = await setup()
    const disconnect = jest.fn().mockResolvedValue(undefined)
    ;(client as any).signClient = { disconnect }
    ;(client as any).messageIds = ['pending-1']

    await client.closeActiveSession('tz1active')

    expect(received).toHaveLength(1)
    expect(received[0].message.type).toBe(BeaconMessageType.Disconnect)
    expect(received[0].id).not.toBe('pending-1')
    expect((client as any).messageIds).toEqual(['pending-1'])
    expect(disconnect).toHaveBeenCalledTimes(1)
  })
})

describe('session restore is bound to the active account', () => {
  beforeEach(() => jest.clearAllMocks())

  function storeWith(topics: string[]) {
    const sessions: Record<string, SessionTypes.Struct> = {}
    topics.forEach((t) => (sessions[t] = makeSession(t)))
    return {
      session: { keys: topics, get: jest.fn((t: string) => sessions[t]) },
      connect: jest.fn().mockRejectedValue(new Error('no proposal in this test')),
      core: { pairing: { getPairings: () => [] } }
    } as any
  }

  function prepare(topics: string[]) {
    const client = new WalletConnectCommunicationClient(wcOptions, isLeader)
    const signClient = storeWith(topics)
    jest.spyOn(client as any, 'getSignClient').mockResolvedValue(signClient)
    jest.spyOn(client as any, 'closeSignClient').mockResolvedValue(undefined)
    jest.spyOn(client as any, 'isSessionValid').mockResolvedValue(true)
    jest.spyOn(client as any, 'checkAndExtendSession').mockResolvedValue(undefined)
    jest.spyOn(client as any, 'updateStorageWallet').mockImplementation(() => undefined)
    jest.spyOn(client as any, 'setDefaultAccountAndNetwork').mockImplementation(() => undefined)
    return { client, signClient }
  }

  it('init restores the stored session when it is not the newest', async () => {
    const { client } = prepare(['topic-stored', 'topic-newest'])
    client.setPreferredSessionTopic('topic-stored')

    await client.init()

    expect(client.currentSession()?.topic).toBe('topic-stored')
  })

  it('init restores the newest session when nothing is stored', async () => {
    const { client } = prepare(['topic-stored', 'topic-newest'])

    await client.init()

    expect(client.currentSession()?.topic).toBe('topic-newest')
  })

  const expectStoredSessionWarning = (topic: string) => {
    expect(mockLoggerWarn).toHaveBeenCalledWith(
      'findSessionToRestore',
      expect.stringContaining(topic)
    )
    expect(mockLoggerWarn).toHaveBeenCalledWith(
      'findSessionToRestore',
      expect.stringContaining('new pairing is needed')
    )
  }

  it('init does not adopt an unrelated session when the stored one is gone', async () => {
    const { client, signClient } = prepare(['topic-other', 'topic-newest'])
    client.setPreferredSessionTopic('topic-stored')

    await expect(client.init()).rejects.toThrow()

    expect(client.currentSession()).toBeUndefined()
    expect(signClient.connect).toHaveBeenCalledTimes(1)
    expectStoredSessionWarning('topic-stored')
  })

  it('refreshState restores the stored session when it is not the newest', async () => {
    const { client } = prepare(['topic-stored', 'topic-newest'])
    client.setPreferredSessionTopic('topic-stored')

    await (client as any).refreshState()

    expect(client.currentSession()?.topic).toBe('topic-stored')
  })

  it('refreshState restores the session now stored for the account, not the stale topic', async () => {
    const { client } = prepare(['topic-newest'])
    // Another tab replaced the session for the same address.
    client.setPreferredSessionTopic('topic-old', async () => 'topic-newest')

    await (client as any).refreshState()

    expect(client.currentSession()?.topic).toBe('topic-newest')
  })

  it('refreshState keeps the given topic when the stored one cannot be read', async () => {
    const { client } = prepare(['topic-stored', 'topic-newest'])
    client.setPreferredSessionTopic('topic-stored', async () => {
      throw new Error('storage unavailable')
    })

    await (client as any).refreshState()

    expect(client.currentSession()?.topic).toBe('topic-stored')
  })

  it('refreshState still warns and does not adopt another session when the stored topic is gone too', async () => {
    const { client } = prepare(['topic-other'])
    client.setPreferredSessionTopic('topic-old', async () => 'topic-newer')

    await (client as any).refreshState()

    expect(client.currentSession()).toBeUndefined()
    expectStoredSessionWarning('topic-newer')
  })

  it('refreshState restores the newest session when nothing is stored', async () => {
    const { client } = prepare(['topic-stored', 'topic-newest'])

    await (client as any).refreshState()

    expect(client.currentSession()?.topic).toBe('topic-newest')
  })

  it('refreshState does not adopt an unrelated session when the stored one is gone', async () => {
    const { client } = prepare(['topic-other', 'topic-newest'])
    client.setPreferredSessionTopic('topic-stored')

    await (client as any).refreshState()

    expect(client.currentSession()).toBeUndefined()
    expectStoredSessionWarning('topic-stored')
  })
})
