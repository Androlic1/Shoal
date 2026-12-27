import fs from 'node:fs'
import type { Address, Hex, PublicClient, WalletClient } from 'viem'

type Artifact = { abi: unknown[]; bytecode: { object: string; linkReferences: Record<string, Record<string, { start: number; length: number }[]>> } }

export function artifact(name: string, file = name): Artifact {
  return JSON.parse(fs.readFileSync(new URL(`../../contracts/out/${file}.sol/${name}.json`, import.meta.url), 'utf8'))
}

/// Puts library addresses into the places the compiler left for them.
export function link(a: Artifact, libraries: Record<string, Address>): Hex {
  let code = a.bytecode.object.replace(/^0x/, '')
  for (const refs of Object.values(a.bytecode.linkReferences)) {
    for (const [name, places] of Object.entries(refs)) {
      const address = libraries[name]
      if (!address) throw new Error(`No address for library ${name}.`)
      for (const { start, length } of places) {
        code = code.slice(0, start * 2) + address.slice(2).toLowerCase() + code.slice((start + length) * 2)
      }
    }
  }
  if (code.includes('__$')) throw new Error('A library is still unlinked.')
  return `0x${code}`
}

/// PoseidonT3 of the poseidon-solidity package, at the address its
/// deterministic deployment gives on every chain. It is on BNB Chain and on
/// its test network already.
export const POSEIDON_T3: Address = '0x3333333C0A88F9BE4fd23ed0536F9B6c427e3B93'

export type Deployment = { poseidon: Address; verifier: Address; shoal: Address; block: bigint; hashes: Hex[] }

/// Deploys the Semaphore verifier and Shoal, linked to the PoseidonT3 library
/// that is already on the chain.
export async function deployShoal(publicClient: PublicClient, wallet: WalletClient, registry: Address): Promise<Deployment> {
  const code = await publicClient.getCode({ address: POSEIDON_T3 })
  if (!code || code === '0x') throw new Error(`PoseidonT3 is not deployed at ${POSEIDON_T3} on this chain.`)
  const hashes: Hex[] = []
  const put = async (name: string, args: unknown[] = [], libraries: Record<string, Address> = {}) => {
    const a = artifact(name)
    const hash = await wallet.deployContract({ abi: a.abi, bytecode: link(a, libraries), args, account: wallet.account!, chain: wallet.chain } as never)
    hashes.push(hash)
    const receipt = await publicClient.waitForTransactionReceipt({ hash })
    if (receipt.status !== 'success' || !receipt.contractAddress) throw new Error(`Deploying ${name} failed.`)
    return { address: receipt.contractAddress, block: receipt.blockNumber }
  }
  const verifier = await put('SemaphoreVerifier')
  const shoal = await put('Shoal', [registry, verifier.address], { PoseidonT3: POSEIDON_T3 })
  return { poseidon: POSEIDON_T3, verifier: verifier.address, shoal: shoal.address, block: shoal.block, hashes }
}

/// Deploys one contract and returns its address.
async function put(publicClient: PublicClient, wallet: WalletClient, name: string, args: unknown[], libraries: Record<string, Address> = {}): Promise<Address> {
  const a = artifact(name)
  const hash = await wallet.deployContract({ abi: a.abi, bytecode: link(a, libraries), args, account: wallet.account!, chain: wallet.chain } as never)
  const receipt = await publicClient.waitForTransactionReceipt({ hash })
  if (receipt.status !== 'success' || !receipt.contractAddress) throw new Error(`Deploying ${name} failed.`)
  return receipt.contractAddress
}

/// Deploys Rosters, linked to the same PoseidonT3 library as Shoal.
export async function deployRosters(publicClient: PublicClient, wallet: WalletClient): Promise<Address> {
  const code = await publicClient.getCode({ address: POSEIDON_T3 })
  if (!code || code === '0x') throw new Error(`PoseidonT3 is not deployed at ${POSEIDON_T3} on this chain.`)
  return put(publicClient, wallet, 'Rosters', [], { PoseidonT3: POSEIDON_T3 })
}

/// Deploys the SealedOpening module's implementation, bound for good to this Shoal and these Rosters.
export async function deploySealedOpening(publicClient: PublicClient, wallet: WalletClient, shoal: Address, rosters: Address): Promise<Address> {
  return put(publicClient, wallet, 'SealedOpening', [shoal, rosters])
}
