// Called by the Solidity tests through vm.ffi. Prints ABI-encoded hex.
//   node prove.mjs commit <seed>...
//   node prove.mjs prove <seed> <message> <scope> <commitment>...
// A group is the empty first leaf followed by the commitments, as in Shoal.
import { Identity } from '@semaphore-protocol/identity'
import { Group } from '@semaphore-protocol/group'
import { generateProof } from '@semaphore-protocol/proof'
import { encodeAbiParameters, keccak256, toHex } from 'viem'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const artifacts = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../web/public/artifacts')
const EMPTY_LEAF = BigInt(keccak256(toHex('shoal.empty-leaf'))) >> 8n
const [mode, ...args] = process.argv.slice(2)

if (mode === 'commit') {
  const out = args.map((seed) => new Identity(seed).commitment)
  process.stdout.write(encodeAbiParameters([{ type: 'uint256[]' }], [out]))
} else if (mode === 'prove') {
  const [seed, message, scope, ...commitments] = args
  const group = new Group([EMPTY_LEAF, ...commitments.map(BigInt)])
  const depth = Math.max(group.depth, 1)
  const p = await generateProof(new Identity(seed), group, BigInt(message), BigInt(scope), depth, {
    wasm: `${artifacts}/semaphore-${depth}.wasm`,
    zkey: `${artifacts}/semaphore-${depth}.zkey`,
  })
  process.stdout.write(
    encodeAbiParameters(
      [{ type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256[8]' }],
      [BigInt(p.merkleTreeDepth), BigInt(p.merkleTreeRoot), BigInt(p.nullifier), BigInt(p.message), BigInt(p.scope), p.points.map(BigInt)],
    ),
  )
} else {
  process.stderr.write('unknown mode\n')
  process.exit(2)
}
process.exit(0)
