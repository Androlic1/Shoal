// Launching a token on OpenFour from a script, with the signature its signer gives.
import fs from 'node:fs'
import type { Address, Hex, PublicClient, WalletClient } from 'viem'
import { createToken, type Launch } from '../../sdk/src/launch.js'

export { encodeCreateArgs, type Launch } from '../../sdk/src/launch.js'

/// Creates the token and returns its address. `signer` is the wallet the Core
/// accepts creations from; on a developer-owned OpenFour that is its deployer.
export async function launchToken(publicClient: PublicClient, creator: WalletClient, signer: WalletClient, core: Address, l: Launch): Promise<Address> {
  const made = await createToken({ publicClient, wallet: creator }, core, l, (raw) => signer.signMessage({ account: signer.account!, message: { raw } }))
  return made.token
}

/// The wallet whose signature the Core takes for a creation: the key in SIGNER_KEY_FILE where the Core's owner has
/// named a signer of its own, otherwise the deployer, which is the signer of a developer-owned set as it is made.
export function creationSigner<W extends WalletClient>(deployer: W, walletOf: (key: Hex) => W): W {
  const file = process.env.SIGNER_KEY_FILE
  if (!file) return deployer
  const key = fs.readFileSync(file, 'utf8').trim()
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error('SIGNER_KEY_FILE does not hold a private key.')
  return walletOf(key as Hex)
}
