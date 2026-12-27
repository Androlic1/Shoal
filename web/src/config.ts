import type { Address, Hex } from 'viem'
import local from './deployments/local.json'
import bscTestnet from './deployments/bscTestnet.json'

export type Network = {
  key: string
  name: string
  chainId: number
  /// True for networks whose coin has no value. Demo wallets exist only there.
  test: boolean
  currency: string
  rpc: string[]
  explorer: string
  registry: Address
  verifier: Address
  shoal: Address
  /// The Rosters contract, where one is deployed for this Shoal. Without it rosters are not offered on this network.
  rosters?: Address
  /// OpenFour tokens offered in the "open a round" form.
  tokens: { address: Address; note: string }[]
  /// The round that was the opening round of a sealed launch on this network, if one was run.
  launchRound?: number
  /// The opening round of a sealed launch that was bound to a roster on this network, if one was run.
  rosterRound?: number
  /// Set where a sealed launch can be started: the OpenFour preset that carries the SealedOpening module, and the
  /// amounts a token of that preset is created with. `signerKey` is there only on a local test chain: the key its
  /// OpenFour takes creations from, published like the demo keys. Elsewhere the creation needs the signer's own wallet.
  sealed?: { presetId: string; maxSupply: string; saleAmount: string; raiseAmount: string; signerKey?: Hex }
  /// A relayer service, if one is run for this network.
  relayerUrl: string
  /// Keys published in this page so that anyone can try the site with no
  /// wallet and no coin. They hold test coin only and anyone can use them.
  demo: { relayerKey: Hex; wallets: Hex[]; feeBps: number; gift?: string } | null
}

// scripts/local.ts writes the local network's file; it is not kept in git.
const generated = import.meta.glob('./deployments/local.generated.json', { eager: true, import: 'default' }) as Record<string, Network>
const localNetwork = Object.values(generated)[0] ?? (local as Network)

const all: Record<string, Network> = { local: localNetwork, bscTestnet: bscTestnet as Network }

function pick(): Network {
  const asked = new URLSearchParams(window.location.search).get('net')
  const fromBuild = (import.meta.env.VITE_NETWORK as string | undefined) ?? 'bscTestnet'
  return all[asked ?? ''] ?? all[fromBuild] ?? (bscTestnet as Network)
}

export const network: Network = pick()
export const deployed = network.shoal !== '0x0000000000000000000000000000000000000000'
export const ARTIFACTS = { base: new URL('./artifacts', document.baseURI).href }
