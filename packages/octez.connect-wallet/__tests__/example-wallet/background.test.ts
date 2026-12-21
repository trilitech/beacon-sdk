// Runs the background script of examples/chrome-extension on operation requests, from the message
// of the dApp to the reply it gets. `chrome` and WalletClient are stubbed. octez.js, its signer and
// bip39 are dependencies of the example only, so they are virtual mocks here.

import { Serializer, getSenderId } from '@tezos-x/octez.connect-core'
import { BeaconErrorType, BeaconMessageType, StorageKey } from '@tezos-x/octez.connect-types'
import {
  createReceiverSessionKey,
  createSenderSessionKey,
  decryptCryptoboxPayload,
  encryptCryptoboxPayload,
  getKeypairFromSeed,
  toHex
} from '@tezos-x/octez.connect-utils'

const mockClient = {
  init: jest.fn(async () => undefined),
  connect: jest.fn(),
  respond: jest.fn(async () => undefined)
} as any
const mockBatch = jest.fn((_operations: unknown[]) => ({ send: async () => ({ hash: 'opHash' }) }))

jest.mock('@tezos-x/octez.connect-wallet', () => ({ WalletClient: jest.fn(() => mockClient) }), {
  virtual: true
})
jest.mock(
  '@tezos-x/octez.js',
  () => ({
    OpKind: { TRANSACTION: 'transaction', ORIGINATION: 'origination' },
    TezosToolkit: jest.fn(() => ({ setProvider: jest.fn(), contract: { batch: mockBatch } }))
  }),
  { virtual: true }
)
jest.mock(
  '@tezos-x/octez.js-signer',
  () => ({
    InMemorySigner: {
      fromSecretKey: async () => ({
        publicKeyHash: async () => 'tz1',
        publicKey: async () => 'edpk'
      })
    }
  }),
  { virtual: true }
)
jest.mock('bip39', () => ({}), { virtual: true })

const request = (id: string, ...operationDetails: object[]) => ({
  id,
  version: '2',
  senderId: 'dapp',
  type: BeaconMessageType.OperationRequest,
  network: { type: 'mainnet' },
  operationDetails
})

describe('example wallet: background handling of operation number fields', () => {
  const sentToTab = jest.fn(async (_tabId: number, _message: any) => undefined)
  let walletKeys: any
  let dappKeys: any
  let sendToBackground: (type: string, payload: unknown) => Promise<any>
  let receiveP2P: (message: unknown) => Promise<void>

  beforeAll(async () => {
    walletKeys = await getKeypairFromSeed('wallet')
    dappKeys = await getKeypairFromSeed('dapp')
    mockClient.keyPair = Promise.resolve(walletKeys)
    mockClient.beaconId = Promise.resolve(toHex(walletKeys.publicKey))

    const local: Record<string, unknown> = {
      [StorageKey.TRANSPORT_P2P_PEERS_WALLET]: [{ publicKey: toHex(dappKeys.publicKey) }]
    }
    const addListener = jest.fn()
    ;(global as any).chrome = {
      runtime: {
        id: 'extension',
        getURL: (path: string) => path,
        sendMessage: async () => undefined,
        onMessage: { addListener },
        onStartup: { addListener: jest.fn() },
        onInstalled: { addListener: jest.fn() }
      },
      storage: {
        local: {
          get: (_keys: unknown, callback?: (items: object) => void) =>
            callback ? callback(local) : Promise.resolve(local),
          set: async () => undefined
        },
        session: {
          get: async () => ({}),
          set: async () => undefined,
          remove: async () => undefined
        }
      },
      action: {
        setBadgeText: async () => undefined,
        setBadgeBackgroundColor: async () => undefined,
        openPopup: jest.fn(async () => undefined)
      },
      tabs: { query: async () => [{ id: 1 }], sendMessage: sentToTab }
    }

    // The background logs every request it refuses.
    jest.spyOn(console, 'log').mockImplementation(() => undefined)
    jest.spyOn(console, 'error').mockImplementation(() => undefined)
    require('../../../../examples/chrome-extension/src/background/index')
    const onMessage = addListener.mock.calls[0][0]
    sendToBackground = (type, payload) =>
      new Promise((resolve) => onMessage({ type, payload }, {}, resolve))
    await sendToBackground('INIT_WALLET', { type: 'privateKey', value: 'edsk' })
    while (!mockClient.connect.mock.calls.length) await new Promise((r) => setTimeout(r, 5))
    receiveP2P = mockClient.connect.mock.calls[0][0]
  })

  afterAll(() => jest.restoreAllMocks())

  const openPopup = () => (global as any).chrome.action.openPopup

  it('answers a bad fee with an error over P2P, and does not show the request', async () => {
    await receiveP2P(request('p2p', { kind: 'transaction', amount: '0', fee: '1e9' }))

    expect(mockClient.respond).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'p2p',
        type: BeaconMessageType.Error,
        errorType: BeaconErrorType.PARAMETERS_INVALID_ERROR
      })
    )
    expect(openPopup()).not.toHaveBeenCalled()
  })

  it('answers a bad fee on the extension channel with an error the dApp accepts', async () => {
    const message = request('ext', { kind: 'transaction', amount: '0', fee: '1e9' })
    const { send } = createSenderSessionKey(dappKeys, toHex(walletKeys.publicKey))
    await sendToBackground('BEACON_MESSAGE', {
      encryptedPayload: await encryptCryptoboxPayload(
        await new Serializer().serialize(message),
        send
      )
    })

    expect(sentToTab).toHaveBeenCalledTimes(1)
    const { encryptedPayload } = sentToTab.mock.calls[0][1].payload.message
    const { receive } = createReceiverSessionKey(dappKeys, toHex(walletKeys.publicKey))
    const reply = await new Serializer().deserialize(
      await decryptCryptoboxPayload(Buffer.from(encryptedPayload, 'hex'), receive)
    )
    expect(reply).toMatchObject({
      id: 'ext',
      type: BeaconMessageType.Error,
      errorType: BeaconErrorType.PARAMETERS_INVALID_ERROR,
      // DAppClient drops an extension message with any other senderId.
      senderId: await getSenderId(toHex(walletKeys.publicKey))
    })
    expect(openPopup()).not.toHaveBeenCalled()
  })

  it('signs the mutez values it showed', async () => {
    await receiveP2P(
      request(
        'ok',
        { kind: 'transaction', amount: 5, fee: 1000 },
        { kind: 'origination', balance: '1000', script: { code: [], storage: {} } }
      )
    )
    const result = await sendToBackground('APPROVE_REQUEST', { requestId: 'ok', approval: {} })

    expect(result).toEqual({ success: true })
    expect(mockBatch).toHaveBeenCalledWith([
      expect.objectContaining({ kind: 'transaction', amount: 5, mutez: true, fee: 1000 }),
      expect.objectContaining({ kind: 'origination', balance: 1000, mutez: true })
    ])
  })
})
