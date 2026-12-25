// Launching a token on OpenFour from a script, with the signature its signer gives.
import type { Address, PublicClient, WalletClient } from 'viem'
import { createToken, type Launch } from '../../sdk/src/launch.js'

export { encodeCreateArgs, type Launch } from '../../sdk/src/launch.js'

/// Creates the token and returns its address. `signer` is the wallet the Core
/// accepts creations from; on a developer-owned OpenFour that is its deployer.
export async function launchToken(publicClient: PublicClient, creator: WalletClient, signer: WalletClient, core: Address, l: Launch): Promise<Address> {
  const made = await createToken({ publicClient, wallet: creator }, core, l, (raw) => signer.signMessage({ account: signer.account!, message: { raw } }))
  return made.token
}
