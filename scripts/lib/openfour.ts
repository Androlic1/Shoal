// Launching a token on OpenFour from a script: the creation arguments as the
// Core reads them, and the signature its signer gives.
import { encodeAbiParameters, encodePacked, keccak256, parseAbi, zeroAddress, zeroHash, type Address, type Hex, type PublicClient, type WalletClient } from 'viem'

const createAbi = parseAbi(['function createToken(bytes createArgs, bytes signature) payable returns (address)'])

export type Launch = {
  presetId: bigint
  name: string
  symbol: string
  maxSupply: bigint
  saleAmount: bigint
  raiseAmount: bigint
  quoteAsset: Address
  tradeParams?: Hex
}

export function encodeCreateArgs(l: Launch, requestId: bigint, validTimestamp: bigint): Hex {
  return encodeAbiParameters(
    [
      {
        type: 'tuple',
        components: [
          { name: 'requestId', type: 'uint256' },
          { name: 'presetId', type: 'uint256' },
          { name: 'validTimestamp', type: 'uint256' },
          { name: 'createFee', type: 'uint256' },
          { name: 'presaleQuote', type: 'uint256' },
          { name: 'antiSniperEnabled', type: 'bool' },
          { name: 'partner', type: 'address' },
          {
            name: 'initParams',
            type: 'tuple',
            components: [
              { name: 'name', type: 'string' },
              { name: 'symbol', type: 'string' },
              { name: 'tokenUri', type: 'string' },
              { name: 'maxSupply', type: 'uint256' },
              { name: 'saleAmount', type: 'uint256' },
              { name: 'raiseAmount', type: 'uint256' },
              { name: 'quoteAsset', type: 'address' },
              { name: 'tokenSalt', type: 'bytes32' },
              { name: 'tokenParams', type: 'bytes' },
              { name: 'vaultParams', type: 'bytes' },
              { name: 'curveParams', type: 'bytes' },
              { name: 'tradeParams', type: 'bytes' },
              { name: 'migrateParams', type: 'bytes' },
              { name: 'customDataParams', type: 'bytes' },
            ],
          },
        ],
      },
    ],
    [
      {
        requestId,
        presetId: l.presetId,
        validTimestamp,
        createFee: 0n,
        presaleQuote: 0n,
        antiSniperEnabled: false,
        partner: zeroAddress,
        initParams: {
          name: l.name,
          symbol: l.symbol,
          tokenUri: '',
          maxSupply: l.maxSupply,
          saleAmount: l.saleAmount,
          raiseAmount: l.raiseAmount,
          quoteAsset: l.quoteAsset,
          tokenSalt: zeroHash,
          tokenParams: '0x',
          vaultParams: '0x',
          curveParams: '0x',
          tradeParams: l.tradeParams ?? '0x',
          migrateParams: '0x',
          customDataParams: '0x',
        },
      },
    ],
  )
}

/// Creates the token and returns its address. `signer` is the wallet the Core
/// accepts creations from; on a developer-owned OpenFour that is its deployer.
export async function launchToken(publicClient: PublicClient, creator: WalletClient, signer: WalletClient, core: Address, l: Launch): Promise<Address> {
  const me = creator.account!.address
  const chainId = await publicClient.getChainId()
  const args = encodeCreateArgs(l, BigInt(Date.now()), (await publicClient.getBlock()).timestamp + 3600n)
  const signature = await signer.signMessage({
    account: signer.account!,
    message: { raw: keccak256(encodePacked(['string', 'uint256', 'address', 'bytes32'], ['createOpenFourToken', BigInt(chainId), me, keccak256(args)])) },
  })
  const created = await publicClient.simulateContract({ address: core, abi: createAbi, functionName: 'createToken', args: [args, signature], account: creator.account! })
  const hash = await creator.writeContract(created.request as never)
  const receipt = await publicClient.waitForTransactionReceipt({ hash })
  if (receipt.status !== 'success') throw new Error('The token was not created.')
  return created.result
}
