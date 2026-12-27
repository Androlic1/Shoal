// A launch on OpenFour whose first buy is a Shoal round.
//
// Deploys Rosters, registers the SealedOpening trade module and a preset that
// uses it on a developer-owned OpenFour Registry, creates a token with that
// preset, and shows the whole mechanism against the real Core:
//   - nobody can buy the new token directly;
//   - the opener names one round as the opening round, once, and only a
//     round whose terms meet the module's rules: at least 10 wallets, no
//     wallet above a tenth, shares in two or more parts over an hour or more,
//     and a buy that must be made before the token's sealed time runs out;
//   - a Shoal round opened by someone else cannot buy, and nor can a second
//     round of the opener's own;
//   - the named round buys, at one price for every ticket;
//   - after that the token is open to everyone.
//
//   RPC=...  REGISTRY=0x...  DEPLOYER_KEY_FILE=/path/outside/the/repo
//   [SIGNER_KEY_FILE=...]  the key of the Core's signer, if its owner named one other than the deployer
//   [SHOAL=0x...]      an existing Shoal; a new one is deployed if not given
//   [ROSTERS=0x...]    an existing Rosters contract; without it the one NETWORK's file names,
//                      and a new one is deployed if there is none
//   [REGISTER_ONLY=1]  stop once Rosters and the module are deployed and the module and its
//                      preset are registered: no token is created and no round is run.
//                      CROWD_FILE is not needed then
//   [NETWORK=bscTestnet]  also write the Rosters address and the preset into
//                      web/src/deployments/<NETWORK>.json, which the site reads; SHOAL must be
//                      the contract that file names
//   [BASE_PRESET=...]  the bonding preset to start from; the first one on the Registry if not given
//   [SALE_SECONDS=45]  how long each round sells tickets
//   [OUT=file.json]    where to write the addresses
//   CROWD_FILE=/path/outside/the/repo  where the keys of the round's wallets are kept;
//                      they are test-network keys
//   [CROWD=24]         the opener's round is taken by this many new wallets, one to CAP
//                      tickets each, and only they are invited; at least 20, so that ten
//                      wallets at the cap hold no more than the fewest tickets
//   [CAP=3]            the most tickets one wallet may take
//   [GROUPS=4]         the crowd's wallets get their coin from this many separate wallets
//   [TICKET=0.0005]    the price of a ticket
//   [SEALED_FOR=7200]  seconds the token stays sealed if the opening round does not buy;
//                      the opening round's buy must be made by then
//   [CLAIM_DELAY=0]    seconds after the buy before a claim is accepted
//   [PARTS=2 PART_INTERVAL=3600]  shares of the opening round are paid in this many equal
//                      parts, one every PART_INTERVAL seconds; the last must open an hour
//                      or more after the buy
//   [PRIVATE=0]        this many of the crowd's wallets are invited privately,
//                      by a code and not by address, and take their tickets with a proof;
//                      the rest are named by address
//   [ROSTER=1]         the launch is bound to a roster: every wallet of the crowd makes an
//                      invitation code, a separate keeper key opens a roster and adds the
//                      codes, the token is created bound to it, and the opening round
//                      carries the roster's codes and no wallet by address
//
// The caller must be the Registry's owner, which on a set made with OpenFour's
// fork-deploy kit is its deployer. It is not for BNB Chain itself: there
// OpenFour registers modules after its own review.
import fs from 'node:fs'
import {
  createPublicClient,
  createWalletClient,
  decodeErrorResult,
  encodePacked,
  formatEther,
  formatUnits,
  http,
  isAddress,
  parseAbi,
  parseEther,
  parseUnits,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
} from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { bsc } from 'viem/chains'
import * as sdk from '../sdk/src/index.js'
import { deployRosters, deploySealedOpening, deployShoal } from './lib/deploy.js'
import { creationSigner, launchToken } from './lib/openfour.js'
import { registerSealedOpening, registryAdminAbi, SEALED_MODULE_KEY } from './lib/sealed.js'

const need = (name: string): string => {
  const v = process.env[name]
  if (!v) throw new Error(`Set ${name}.`)
  return v
}
const RPC = need('RPC')
const REGISTRY = need('REGISTRY') as Address
if (!isAddress(REGISTRY)) throw new Error('REGISTRY must be an address.')
const SALE = BigInt(process.env.SALE_SECONDS ?? 45)
const TICKET = parseEther(process.env.TICKET ?? '0.0005')
const SEALED_FOR = BigInt(process.env.SEALED_FOR ?? 7200)
const CROWD = Number(process.env.CROWD ?? 24)
const CAP = Number(process.env.CAP ?? 3)
const GROUPS = Math.max(1, Number(process.env.GROUPS ?? 4))
const CLAIM_DELAY = Number(process.env.CLAIM_DELAY ?? 0)
const PARTS = Number(process.env.PARTS ?? 2)
const PART_INTERVAL = PARTS > 1 ? Number(process.env.PART_INTERVAL ?? 3600) : 0
const ROSTER = process.env.ROSTER === '1'
const REGISTER_ONLY = process.env.REGISTER_ONLY === '1'
// With a roster every wallet of the crowd comes by its code: the round may name no wallet by address.
const PRIVATE = ROSTER ? CROWD : Math.min(CROWD, Number(process.env.PRIVATE ?? 0))
const ARTIFACTS = { base: new URL('../web/public/artifacts', import.meta.url).pathname }
if (!process.env.CROWD_FILE && !REGISTER_ONLY) throw new Error('Set CROWD_FILE.')
// The round the launch opens with, checked against the module's rules before anything is sent.
const took = Array.from({ length: CROWD }, (_, i) => 1 + (i % CAP))
const total = took.reduce((x, y) => x + y, 0)
const MIN_TICKETS = CAP * sdk.OPENING_RULES.shareDivisor
// A round for a roster has room for every member at the limit for one wallet, whatever the crowd here takes.
const MOST_TICKETS = process.env.ROSTER === '1' ? Math.max(total, CROWD * CAP) : total
// As many wallets as the contract allows for this cap: fewer must not be able to take every ticket.
const MIN_WALLETS = Math.max(sdk.OPENING_RULES.minWallets, Math.min(Math.floor(CROWD * 0.8), Math.ceil(total / CAP)))
{
  const broken = sdk.openingRuleBroken({ minTickets: MIN_TICKETS, maxPerWallet: CAP, minWallets: MIN_WALLETS, claimDelay: CLAIM_DELAY, parts: PARTS, partInterval: PART_INTERVAL })
  if (broken) throw new Error(broken)
  if (total < MIN_TICKETS || CROWD < MIN_WALLETS)
    throw new Error(`CROWD=${CROWD} wallets take ${total} tickets; the round needs ${MIN_TICKETS} tickets from ${MIN_WALLETS} wallets. Raise CROWD.`)
  const short = ROSTER ? sdk.rosterListProblem(CROWD - 1, MIN_WALLETS) : null
  if (short) throw new Error(short)
}

const chainId = await createPublicClient({ transport: http(RPC) }).getChainId()
if (chainId === 56) throw new Error('Not on BNB Chain itself: OpenFour registers modules there.')
const chain = { ...bsc, id: chainId, rpcUrls: { default: { http: [RPC] } } }
const publicClient = createPublicClient({ chain, transport: http(RPC) })
const walletOf = (k: Hex) => createWalletClient({ account: privateKeyToAccount(k), chain, transport: http(RPC) })
const opener = walletOf(fs.readFileSync(need('DEPLOYER_KEY_FILE'), 'utf8').trim() as Hex)
const me = opener.account.address
// Who signs token creations for the Core: the deployer, unless the Core's owner named another signer.
const signer = creationSigner(opener, walletOf)
// Someone else, who tries to get in first. A new key that holds a little coin for the attempt.
const stranger = walletOf(generatePrivateKey())
const start = await publicClient.getBalance({ address: me })

let failed = 0
const check = (what: string, ok: boolean, detail = '') => {
  if (!ok) failed++
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${detail ? ` (${detail})` : ''}`)
}
const mined = async (hash: Hex) => {
  const r = await publicClient.waitForTransactionReceipt({ hash })
  if (r.status !== 'success') throw new Error(`Transaction ${hash} failed.`)
  return r
}

const registryAbi = registryAdminAbi
const coreAbi = parseAbi([
  'function createToken(bytes createArgs, bytes signature) payable returns (address)',
  'function buy(address token, uint256 amount, uint256 maxPayAmount, uint256 options, bytes proof) payable',
  'function buyByBudget(address token, uint256 maxPayAmount, uint256 minAmountOut, uint256 options, bytes proof) payable',
  'function wrappedNative() view returns (address)',
  'error SealedUntilTheOpeningRound(uint64 sealedUntil)',
  'error CoreErrBudgetNotExecutable()',
  'error CoreErrTradeRejected()',
  'error CoreErrTradeMax()',
])
const moduleAbi = parseAbi([
  'function sealedUntil() view returns (uint64)',
  'function opener() view returns (address)',
  'function shoal() view returns (address)',
  'function openingRound() view returns (uint256)',
  'function opened() view returns (bool)',
  'function descriptor() view returns (bytes8 tagId, string tag, string version)',
])

/// The name of the error a call fails with, read from the revert data wherever viem put it.
function errorName(e: unknown): string {
  let at = e as { data?: unknown; cause?: unknown; shortMessage?: string; message?: string } | undefined
  let text = ''
  while (at) {
    text ||= at.shortMessage ?? ''
    const data = typeof at.data === 'string' ? at.data : (at.data as { data?: string } | undefined)?.data
    if (typeof data === 'string' && data.startsWith('0x') && data.length >= 10) {
      try {
        return decodeErrorResult({ abi: [...coreAbi, ...sdk.sealedOpeningAbi, ...sdk.shoalAbi], data: data as Hex }).errorName
      } catch {
        return data.slice(0, 10)
      }
    }
    const named = (at.data as { errorName?: string } | undefined)?.errorName
    if (named) return named
    at = at.cause as typeof at
  }
  return text || String((e as Error).message).slice(0, 120)
}

if ((await publicClient.readContract({ address: REGISTRY, abi: registryAbi, functionName: 'owner' })).toLowerCase() !== me.toLowerCase()) {
  throw new Error('The deployer does not own this Registry.')
}
const core = await publicClient.readContract({ address: REGISTRY, abi: registryAbi, functionName: 'openFourCore' })

// --- Shoal
let shoal = process.env.SHOAL as Address | undefined
if (!shoal) {
  const d = await deployShoal(publicClient, opener, REGISTRY)
  shoal = d.shoal
  console.log(`Shoal ${shoal}, verifier ${d.verifier}`)
}

// --- Rosters, the module and its preset
const networkFile = process.env.NETWORK ? new URL(`../web/src/deployments/${process.env.NETWORK}.json`, import.meta.url) : null
const network = networkFile ? (JSON.parse(fs.readFileSync(networkFile, 'utf8')) as Record<string, unknown> & { chainId: number; shoal: string; rosters?: string }) : null
if (network && (network.chainId !== chainId || network.shoal.toLowerCase() !== shoal.toLowerCase()))
  throw new Error(`${process.env.NETWORK}.json is for another chain or another Shoal contract.`)
// The Rosters contract named here, or the one the network's file already names; a new one otherwise.
let rosters = (process.env.ROSTERS ?? network?.rosters) as Address | undefined
if (rosters && !isAddress(rosters)) throw new Error('ROSTERS must be an address.')
if (!rosters) {
  rosters = await deployRosters(publicClient, opener)
  console.log(`Rosters ${rosters}`)
}
const implementation = await deploySealedOpening(publicClient, opener, shoal, rosters)
const TAG = sdk.SEALED_OPENING_TAG
const moduleKey = SEALED_MODULE_KEY
const ids = await publicClient.readContract({ address: REGISTRY, abi: registryAbi, functionName: 'getPresetIds' })
const baseId: bigint | undefined = process.env.BASE_PRESET ? BigInt(process.env.BASE_PRESET) : ids[0]
if (baseId === undefined) throw new Error('The Registry has no preset to start from.')
const registered = await registerSealedOpening(publicClient, REGISTRY, { implementation, basePreset: baseId, author: me }, async (call) => {
  await mined(await opener.writeContract({ address: REGISTRY, abi: registryAbi, ...call } as never))
})
const presetId = registered.presetId
console.log(`module ${implementation}\npreset ${presetId} (from ${registered.baseName}, ${baseId})`)
const SUPPLY = { maxSupply: parseUnits('10000000000', 18), saleAmount: parseUnits('8000000000', 18), raiseAmount: parseUnits(process.env.RAISE_AMOUNT ?? '30', 18) }
// What the site needs to offer sealed launches and rosters on this network.
if (network && networkFile) {
  const file = network
  const path = networkFile
  const sealed = { presetId: presetId.toString(), maxSupply: SUPPLY.maxSupply.toString(), saleAmount: SUPPLY.saleAmount.toString(), raiseAmount: SUPPLY.raiseAmount.toString() }
  // The Rosters address goes right after Shoal's; the rest of the file stays in its order.
  const next: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(file)) {
    if (k === 'rosters') continue
    next[k] = k === 'sealed' ? { ...(v as object), ...sealed } : v
    if (k === 'shoal') next.rosters = rosters
  }
  if (!('sealed' in next)) next.sealed = sealed
  fs.writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`)
  console.log(`wrote web/src/deployments/${process.env.NETWORK}.json`)
}
if (REGISTER_ONLY) {
  const out = { chainId, registry: REGISTRY, shoal, rosters, module: implementation, moduleKey, moduleTag: TAG, presetId: presetId.toString(), basePreset: baseId.toString() }
  if (process.env.OUT) fs.writeFileSync(process.env.OUT, `${JSON.stringify(out, null, 2)}\n`)
  console.log(JSON.stringify(out, null, 2))
  console.log(`spent ${formatEther(start - (await publicClient.getBalance({ address: me })))}`)
  process.exit(0)
}

// --- the round's wallets, and with ROSTER=1 the roster they are members of
const keys = Array.from({ length: CROWD }, () => generatePrivateKey())
const funders = Array.from({ length: GROUPS }, () => generatePrivateKey())
// Each wallet's ticket key, from its own signature; its invitation code is made from it.
const vaults = await Promise.all(keys.map(async (k) => sdk.vaultFromSignature(await walletOf(k).signMessage({ message: sdk.vaultMessage(chainId, shoal) }), chainId, shoal)))
const wbnb = await publicClient.readContract({ address: core, abi: coreAbi, functionName: 'wrappedNative' })
let rosterId = 0n
// The keeper of the roster: a key of its own, which is not the opener's.
const keeperKey = ROSTER ? generatePrivateKey() : null
if (keeperKey) {
  const keeper = walletOf(keeperKey)
  const kept = { publicClient, wallet: keeper, rosters }
  const memberCodes = vaults.map((v) => sdk.invitationCode(sdk.invitationIdentity(v).commitment))
  const gasPrice = await publicClient.getGasPrice()
  // Opening a roster, and adding members a hundred at a time; each code costs a few writes.
  await mined(await opener.sendTransaction({ to: keeper.account.address, value: gasPrice * (400_000n + 150_000n * BigInt(CROWD)) }))
  const made = await sdk.createRoster(kept, process.env.ROSTER_NAME ?? 'Tide members')
  rosterId = made.id
  // As the keeper receives them: codes, read back into the commitments the roster lists.
  // All but the last, who joins after the opener has copied the list: see the round below.
  await sdk.addMembers(
    kept,
    rosterId,
    memberCodes.slice(0, -1).map((c) => sdk.parseInvitationCode(c)),
  )
  const roster = await sdk.readRoster(publicClient, rosters, rosterId)
  check(
    `A keeper who is not the opener opens roster ${rosterId} and adds ${CROWD - 1} members by their codes`,
    roster !== null && roster.size === CROWD - 1 && roster.keeper.toLowerCase() === keeper.account.address.toLowerCase() && roster.keeper.toLowerCase() !== me.toLowerCase(),
    roster ? `"${roster.name}", kept by ${roster.keeper}` : '',
  )
  const notKeeper = await sdk.addMembers({ publicClient, wallet: opener, rosters }, rosterId, [sdk.invitationIdentity(sdk.randomVault(chainId, shoal)).commitment]).then(
    () => 'added',
    (e: unknown) => errorName(e),
  )
  check('The opener cannot add a member to the roster', notKeeper === 'NotTheKeeper', notKeeper)
  // A creation bound to a roster that does not exist, asked of the Core without sending it.
  const none = (await sdk.readRosterCount(publicClient, rosters)) + 1n
  const args = sdk.encodeCreateArgs(
    { presetId, name: 'Nowhere', symbol: 'NOWHERE', ...SUPPLY, quoteAsset: wbnb, tradeParams: sdk.sealedTradeParams(me, Number(SEALED_FOR), none) },
    BigInt(Date.now()),
    (await publicClient.getBlock()).timestamp + 3600n,
  )
  const signature = await signer.signMessage({ account: signer.account, message: { raw: sdk.creationDigest(chainId, me, args) } })
  const unbound = await publicClient.simulateContract({ address: core, abi: coreAbi, functionName: 'createToken', args: [args, signature], account: me }).then(
    () => 'created',
    () => 'refused',
  )
  check('A token cannot be bound to a roster that does not exist', unbound === 'refused', `roster ${none}`)
}

// --- a token made with the preset
const tradeParams = sdk.sealedTradeParams(me, Number(SEALED_FOR), rosterId)
// OpenFour's Core takes a creation signed by its signer: on a developer-owned set the deployer, or the key its owner named.
const token = await launchToken(publicClient, opener, signer, core, {
  presetId,
  name: process.env.TOKEN_NAME ?? 'Tide',
  symbol: process.env.TOKEN_SYMBOL ?? 'TIDE',
  ...SUPPLY,
  quoteAsset: wbnb,
  tradeParams,
})
const info = await sdk.readOpenFourToken(publicClient, REGISTRY, token)
const tradeModule = (await publicClient.readContract({ address: core, abi: sdk.coreAbi, functionName: 'tokens', args: [token] }))[12] as Address
const tag = (await publicClient.readContract({ address: tradeModule, abi: moduleAbi, functionName: 'descriptor' }))[1]
console.log(`token ${token}, trade module ${tradeModule}`)
check('The token is on OpenFour, trading, with the sealed-opening module', info.exists && info.tradable && tag === TAG, tag)
check(
  'The module names this Shoal and this opener',
  (await publicClient.readContract({ address: tradeModule, abi: moduleAbi, functionName: 'shoal' })).toLowerCase() === shoal.toLowerCase() &&
    (await publicClient.readContract({ address: tradeModule, abi: moduleAbi, functionName: 'opener' })).toLowerCase() === me.toLowerCase(),
)

const sealedUntil = await publicClient.readContract({ address: tradeModule, abi: moduleAbi, functionName: 'sealedUntil' })
if (ROSTER) {
  const bound = await sdk.readSealedLaunch(publicClient, REGISTRY, token, shoal)
  check(
    'The token is bound to the roster, on the Rosters contract its module names',
    bound?.roster === rosterId && bound.rosters?.toLowerCase() === rosters.toLowerCase(),
    `roster ${rosterId}`,
  )
}

// --- nobody buys directly
// The Core refuses a buy by budget because it finds nothing it may execute.
// What it answers to a buy of an exact amount depends on the Core: the one
// OpenFour's fork-deploy kit sets up answers CoreErrTradeRejected, the
// official Core on BNB Chain passes the module's own reason on.
const AMOUNT = parseUnits('1000', 18)
const failure = (call: Promise<unknown>) =>
  call.then(
    () => 'allowed',
    (e: unknown) => errorName(e),
  )
const direct = async (account: Address) => {
  const exact = await failure(publicClient.simulateContract({ address: core, abi: coreAbi, functionName: 'buy', args: [token, AMOUNT, TICKET, 0n, '0x'], value: TICKET, account }))
  const budget = await failure(
    publicClient.simulateContract({ address: core, abi: coreAbi, functionName: 'buyByBudget', args: [token, TICKET, 0n, 0n, '0x'], value: TICKET, account }),
  )
  return `${exact}, ${budget}`
}
const SEALED = ['CoreErrTradeRejected, CoreErrBudgetNotExecutable', 'SealedUntilTheOpeningRound, CoreErrBudgetNotExecutable']
await mined(await opener.sendTransaction({ to: stranger.account.address, value: TICKET * 2n + parseEther('0.003') }))
check('A stranger cannot buy the new token', SEALED.includes(await direct(stranger.account.address)), await direct(stranger.account.address))
check('Nor can the opener, from a wallet', SEALED.includes(await direct(me)))

// --- two rounds: one by a stranger, one by the opener
const now = (await publicClient.getBlock()).timestamp
// Every round here must make its buy before the seal ends, as the opening round has to.
const terms = { token, ticketSize: TICKET, minTokensPerTicket: 1n, minTickets: 2, maxTickets: 16, commitEnd: now + SALE, executeEnd: sealedUntil }
const theirs = { publicClient, wallet: stranger, shoal }
const ours = { publicClient, wallet: opener, shoal }
const sneak = await sdk.createRound(theirs, terms)
const commitments = (ctxChain: bigint, id: bigint, n: number) => {
  const vault = sdk.randomVault(Number(ctxChain), shoal)
  return sdk.nextCommitments(vault, id, [], n)
}
await sdk.buyTickets(theirs, sneak.id, commitments(BigInt(chainId), sneak.id, 2), TICKET)
// The opener names the opening round as soon as it exists, before any ticket
// of it is sold, so that everyone who pays can read which round it is.
const nameIt = async (id: bigint) => {
  await mined(await sdk.nameOpeningRound(ours, tradeModule, id))
  check(
    'The opener names the opening round, and the module says which it is',
    (await publicClient.readContract({ address: tradeModule, abi: moduleAbi, functionName: 'openingRound' })) === id,
    `round ${id}`,
  )
}
const naming = (wallet: typeof opener, id: bigint) =>
  sdk.nameOpeningRound({ publicClient, wallet, shoal }, tradeModule, id).then(
    () => 'named',
    (e: unknown) => errorName(e),
  )
check('Nobody but the opener names the opening round', (await naming(stranger, sneak.id)) === 'NotTheOpener', await naming(stranger, sneak.id))
check("The opener cannot name someone else's round", (await naming(opener, sneak.id)) === 'NotTheOpenersRoundForThisToken')
let round: { id: bigint }
let second: { id: bigint }
{
  // The opening round as a launch would run it: only invited wallets, a cap
  // per wallet, a least number of wallets, a price limit, and claims that
  // open some time after the buy.
  // The token cannot be quoted while it is sealed. A second token made on the
  // base preset with the same supply and raise has the same curve and nothing
  // sold, so its price for the full pot is this token's opening price.
  const twin = await launchToken(publicClient, opener, signer, core, {
    presetId: baseId,
    name: 'Tide twin',
    symbol: 'TWIN',
    ...SUPPLY,
    quoteAsset: wbnb,
    tradeParams: '0x',
  })
  const full = await sdk.estimateBuy(publicClient, REGISTRY, twin, TICKET * BigInt(total), shoal)
  check(
    'The opening price is read from a twin token on the same curve',
    full !== null && full > 0n,
    full ? `${formatUnits(full / BigInt(total), 18)} per ticket with every ticket taken` : '',
  )
  const limit = full ? ((full / BigInt(total)) * 90n) / 100n : 1n
  const t0 = (await publicClient.getBlock()).timestamp
  // A round for a roster sells for ten minutes or more after it is named; the rounds opened before the naming take a few more.
  const SALE_CROWD = SALE + BigInt(CROWD) * 12n + BigInt(PRIVATE) * 8n + (ROSTER ? BigInt(sdk.MIN_ROSTER_SALE) + 300n : 0n)
  // Shoal gives a round ten minutes or more to make its buy, and the module wants that time to end inside the seal.
  if (t0 + SALE_CROWD + 600n > sealedUntil) throw new Error(`The sale closes too late for a token sealed for ${SEALED_FOR} seconds. Raise SEALED_FOR.`)
  // The first PRIVATE wallets are invited by a code made from their own ticket key; the opener never sees their address.
  const codes = vaults.slice(0, PRIVATE).map((v) => sdk.invitationCode(sdk.invitationIdentity(v).commitment))
  // With a roster the round's list is not the opener's to write: it is read from the roster, in the roster's order.
  const fromRoster = ROSTER ? await sdk.rosterInvitations(publicClient, rosters, rosterId, 0) : null
  if (fromRoster) {
    // The same round with one code more, the opener's own: the list is no longer the roster's, and the token refuses it.
    const own = sdk.invitationIdentity(sdk.randomVault(chainId, shoal)).commitment
    const padded = await sdk.createRound(ours, {
      token,
      ticketSize: TICKET,
      minTokensPerTicket: limit,
      minTickets: MIN_TICKETS,
      maxTickets: MOST_TICKETS,
      maxPerWallet: CAP,
      minWallets: MIN_WALLETS,
      commitEnd: t0 + SALE_CROWD,
      executeEnd: sealedUntil,
      claimDelay: CLAIM_DELAY,
      parts: PARTS,
      partInterval: PART_INTERVAL,
      invitations: [...fromRoster.invitations, own],
    })
    check(
      "A round that carries the roster's codes and one more of the opener's cannot be named the opening round",
      (await naming(opener, padded.id)) === 'OpeningRoundIsNotTheRoster' &&
        !(await publicClient.readContract({ address: tradeModule, abi: sdk.sealedOpeningAbi, functionName: 'meetsOpeningRules', args: [padded.id] })),
      await naming(opener, padded.id),
    )
  }
  round = await sdk.createRound(ours, {
    token,
    ticketSize: TICKET,
    minTokensPerTicket: limit,
    minTickets: MIN_TICKETS,
    maxTickets: MOST_TICKETS,
    maxPerWallet: CAP,
    minWallets: MIN_WALLETS,
    commitEnd: t0 + SALE_CROWD,
    executeEnd: sealedUntil,
    claimDelay: CLAIM_DELAY,
    parts: PARTS,
    partInterval: PART_INTERVAL,
    invited: keys.slice(PRIVATE).map((k) => privateKeyToAccount(k).address),
    // As the opener receives them: codes, read back into the commitments the round lists. With a roster, the roster's own list.
    invitations: fromRoster ? fromRoster.invitations : codes.map((c) => sdk.parseInvitationCode(c)),
  })
  terms.commitEnd = t0 + SALE_CROWD
  if (ROSTER && keeperKey) {
    // The keeper adds a member after the opener copied the list. The round now carries the roster as it was, with
    // that member left out, and the token refuses it until the opener adds the member's code too.
    const last = sdk.parseInvitationCode(sdk.invitationCode(sdk.invitationIdentity(vaults[CROWD - 1]!).commitment))
    await sdk.addMembers({ publicClient, wallet: walletOf(keeperKey), rosters }, rosterId, [last])
    const meets = () => publicClient.readContract({ address: tradeModule, abi: sdk.sealedOpeningAbi, functionName: 'meetsOpeningRules', args: [round.id] })
    check(
      'A round that carries the roster as it was, with a member added since left out, cannot be named the opening round',
      (await naming(opener, round.id)) === 'OpeningRoundIsNotTheRoster' && !(await meets()),
      await naming(opener, round.id),
    )
    await sdk.invitePrivately(ours, round.id, [last])
    check("With that member's code added the round is the roster again", await meets(), `${CROWD} codes`)
    const full = await sdk.rosterInvitations(publicClient, rosters, rosterId, MIN_WALLETS)
    const like = {
      token,
      ticketSize: TICKET,
      minTokensPerTicket: limit,
      minTickets: MIN_TICKETS,
      maxTickets: MOST_TICKETS,
      maxPerWallet: CAP,
      minWallets: MIN_WALLETS,
      commitEnd: t0 + SALE_CROWD,
      executeEnd: sealedUntil,
      claimDelay: CLAIM_DELAY,
      parts: PARTS,
      partInterval: PART_INTERVAL,
      invitations: full.invitations,
    }
    // One ticket too few for every member to take the limit: the quick could leave a member without.
    const cramped = await sdk.createRound(ours, { ...like, maxTickets: CROWD * CAP - 1 })
    check(
      'A round with the roster but without room for every member cannot be named the opening round',
      (await naming(opener, cramped.id)) === 'OpeningRoundHasNoRoomForTheRoster',
      `${CROWD} members at ${CAP} tickets each, ${CROWD * CAP - 1} tickets`,
    )
    // A sale that closes five minutes from now: too soon for members to act.
    const brief = await sdk.createRound(ours, { ...like, commitEnd: (await publicClient.getBlock()).timestamp + 300n })
    check(
      'A round with the roster whose sale closes in five minutes cannot be named the opening round',
      (await naming(opener, brief.id)) === 'OpeningRoundSellsTooBriefly',
      await naming(opener, brief.id),
    )
  }
  // A second round of the opener's own, small and open to all: the way an
  // opener would try to buy ahead of the announced round, or to make the
  // first buy with a few wallets. The module refuses to name it, because a
  // round like it could be filled by two wallets.
  second = await sdk.createRound(ours, terms)
  check(
    'A round that a few wallets could fill cannot be named the opening round',
    (await naming(opener, second.id)) === 'OpeningRoundNeedsMoreWallets' &&
      !(await publicClient.readContract({ address: tradeModule, abi: sdk.sealedOpeningAbi, functionName: 'meetsOpeningRules', args: [second.id] })),
    await naming(opener, second.id),
  )
  check(
    'The round the launch opens with meets the rules for an opening round',
    await publicClient.readContract({ address: tradeModule, abi: sdk.sealedOpeningAbi, functionName: 'meetsOpeningRules', args: [round.id] }),
    `${MIN_WALLETS} wallets or more, ${CAP} tickets a wallet against ${MIN_TICKETS}, ${PARTS} parts`,
  )
  // The same round but for its last moment to buy, one second after the seal ends: by then anyone could have
  // bought first, so the module refuses it. It is open to all wallets and nobody takes a ticket of it.
  const late = await sdk.createRound(ours, {
    token,
    ticketSize: TICKET,
    minTokensPerTicket: limit,
    minTickets: MIN_TICKETS,
    maxTickets: MOST_TICKETS,
    maxPerWallet: CAP,
    minWallets: MIN_WALLETS,
    commitEnd: t0 + SALE_CROWD,
    executeEnd: sealedUntil + 1n,
    claimDelay: CLAIM_DELAY,
    parts: PARTS,
    partInterval: PART_INTERVAL,
  })
  check(
    'A round that could still buy after the seal ends cannot be named the opening round',
    (await naming(opener, late.id)) === 'OpeningRoundCanBuyAfterTheSeal' &&
      !(await publicClient.readContract({ address: tradeModule, abi: sdk.sealedOpeningAbi, functionName: 'meetsOpeningRules', args: [late.id] })),
    await naming(opener, late.id),
  )
  await nameIt(round.id)
  fs.writeFileSync(process.env.CROWD_FILE!, `${JSON.stringify({ round: round.id.toString(), keys, funders, ...(keeperKey ? { keeper: keeperKey } : {}) }, null, 2)}\n`, {
    mode: 0o600,
  })
  if (ROSTER) {
    const named = await sdk.readSealedLaunch(publicClient, REGISTRY, token, shoal)
    check(
      "The module keeps the root of the list the round was named with, and it is the roster's",
      named !== null &&
        named.rosterRoot !== 0n &&
        named.rosterRoot === (await sdk.readInvitationRoot(publicClient, shoal, round.id)) &&
        named.rosterRoot === (await sdk.readRoster(publicClient, rosters, rosterId))?.root,
    )
  }
  // Coin reaches the crowd through separate wallets, a few wallets each, the
  // way a handful of unrelated people would each fund their own.
  const gasPrice = await publicClient.getGasPrice()
  // A purchase with a private invitation also pays for checking its proof.
  const need_ = (n: number) => TICKET * BigInt(n) + gasPrice * (200_000n + 340_000n * BigInt(n) + (PRIVATE > 0 ? 450_000n : 0n))
  const share = (g: number) => keys.map((_, i) => i).filter((i) => i % GROUPS === g)
  for (const [g, f] of funders.entries()) {
    const sum = share(g).reduce((x, i) => x + need_(took[i]!), 0n) + gasPrice * 21_000n * BigInt(share(g).length + 1)
    await mined(await opener.sendTransaction({ to: privateKeyToAccount(f).address, value: sum }))
  }
  for (const [g, f] of funders.entries()) {
    for (const i of share(g)) await mined(await walletOf(f).sendTransaction({ to: privateKeyToAccount(keys[i]!).address, value: need_(took[i]!), gas: 21_000n, gasPrice }))
  }
  const refused = await sdk.buyTickets(theirs, round.id, commitments(BigInt(chainId), round.id, 1), TICKET).then(
    () => 'allowed',
    (e: unknown) => errorName(e),
  )
  check('A wallet that is not invited cannot take a ticket of the opening round', refused === 'NotInvited', refused)
  const listedCodes = await sdk.readInvitations(publicClient, shoal, round.id)
  for (const [i, k] of keys.entries()) {
    const w = walletOf(k)
    const vault = vaults[i]!
    const ctx = { publicClient, wallet: w, shoal }
    const mine = sdk.nextCommitments(vault, round.id, await sdk.readTickets(publicClient, shoal, round.id), took[i]!)
    if (i >= PRIVATE) {
      await sdk.buyTickets(ctx, round.id, mine, TICKET)
      continue
    }
    const proof = await sdk.proveInvitation(
      sdk.invitationIdentity(vault),
      listedCodes,
      { chainId, shoal, round: round.id, wallet: w.account.address, commitments: mine },
      ARTIFACTS,
    )
    if (i === 0) {
      const plain = await sdk.buyTickets(ctx, round.id, mine, TICKET).then(
        () => 'allowed',
        (e: unknown) => errorName(e),
      )
      check('A wallet invited privately is on no list of addresses: without its proof it is refused', plain === 'NotInvited', plain)
      // The proof as another wallet would see it before it is mined: of no use to that wallet.
      const lifted = await sdk.buyTicketsInvited(theirs, round.id, mine, proof, TICKET).then(
        () => 'allowed',
        (e: unknown) => errorName(e),
      )
      check('Its proof is of no use to another wallet that sees it', lifted === 'WrongMessage', lifted)
    }
    await sdk.buyTicketsInvited(ctx, round.id, mine, proof, TICKET)
    if (i === 0) {
      const usedBy = await sdk.invitationUsedBy(publicClient, shoal, round.id, sdk.invitationNullifier(sdk.invitationIdentity(vault), chainId, shoal, round.id))
      check('The round records that an invitation was used by this wallet, under a mark that names no invitation', usedBy?.toLowerCase() === w.account.address.toLowerCase())
      // The same invitation from another wallet: a new proof, the same mark.
      const theirTickets = commitments(BigInt(chainId), round.id, 1)
      const again = await sdk.proveInvitation(
        sdk.invitationIdentity(vault),
        listedCodes,
        { chainId, shoal, round: round.id, wallet: stranger.account.address, commitments: theirTickets },
        ARTIFACTS,
      )
      const second = await sdk.buyTicketsInvited(theirs, round.id, theirTickets, again, TICKET).then(
        () => 'allowed',
        (e: unknown) => errorName(e),
      )
      check('An invitation serves one wallet: handed to a second one, it is refused', second === 'InvitationAlreadyUsed', second)
    }
  }
  const filled = await sdk.readRound(publicClient, shoal, round.id)
  check(`${CROWD} invited wallets took all ${total} tickets`, filled.wallets === CROWD && filled.tickets === total)
  if (PRIVATE > 0)
    check(
      `${PRIVATE} of them came by private invitation; the round lists ${PRIVATE} codes and ${CROWD - PRIVATE} addresses`,
      filled.invitations === PRIVATE && filled.invited === CROWD - PRIVATE,
    )
  if (PARTS > 1) check(`Shares are paid in ${PARTS} parts, one every ${PART_INTERVAL} seconds`, filled.parts === PARTS && filled.partInterval === PART_INTERVAL)
}
// The opener's second round cannot take the named round's place either, and it cannot buy.
await sdk.buyTickets(ours, second.id, commitments(BigInt(chainId), second.id, 2), TICKET)
check('The opening round cannot be changed to another round', (await naming(opener, second.id)) === 'OpeningRoundAlreadyNamed', await naming(opener, second.id))
console.log(`rounds ${sneak.id} (a stranger's), ${round.id} (the opening round) and ${second.id} (the opener's second); waiting for the sale to close`)
for (;;) {
  if ((await publicClient.getBlock()).timestamp > terms.commitEnd) break
  await new Promise((r) => setTimeout(r, 3000))
}

const sneaked = await sdk.execute(theirs, sneak.id).then(
  () => 'bought',
  (e: unknown) => errorName(e),
)
check("A stranger's round on Shoal cannot make the first buy", sneaked !== 'bought', sneaked)
const ahead = await sdk.execute(ours, second.id).then(
  () => 'bought',
  (e: unknown) => errorName(e),
)
check("A second round of the opener's own cannot make the first buy either", ahead !== 'bought', ahead)
check(
  'The token is still sealed after both attempts',
  SEALED.includes(await direct(stranger.account.address)) && !(await publicClient.readContract({ address: tradeModule, abi: moduleAbi, functionName: 'opened' })),
)

const hash = await sdk.execute(ours, round.id)
const bought = await sdk.readRound(publicClient, shoal, round.id)
check(
  'The full round makes the first buy inside its price limit',
  bought.state === 'Bought' && bought.tokensPerTicket > 0n && bought.tokensPerTicket >= bought.minTokensPerTicket,
  `${formatUnits(bought.tokensPerTicket, 18)} per ticket, ${hash}`,
)
check('Shoal is no longer in the middle of a buy', (await publicClient.readContract({ address: shoal, abi: sdk.shoalAbi, functionName: 'buying' })) === 0n)
check(
  'After it the module says the launch has opened, and the token is open to everyone',
  (await publicClient.readContract({ address: tradeModule, abi: moduleAbi, functionName: 'opened' })) && (await direct(stranger.account.address)) === 'allowed, allowed',
  await direct(stranger.account.address),
)

const out = {
  chainId,
  registry: REGISTRY,
  shoal,
  rosters,
  module: implementation,
  moduleKey,
  presetId: presetId.toString(),
  ...(ROSTER ? { roster: rosterId.toString(), rosterKeeper: privateKeyToAccount(keeperKey!).address } : {}),
  token,
  tradeModule,
  round: round.id.toString(),
  strangerRound: sneak.id.toString(),
  secondRound: second.id.toString(),
  sealedUntil: sealedUntil.toString(),
  ticket: TICKET.toString(),
  rules: { minWallets: MIN_WALLETS, maxPerWallet: CAP, minTickets: MIN_TICKETS, parts: PARTS, partInterval: PART_INTERVAL, claimDelay: CLAIM_DELAY },
  privateInvitations: PRIVATE,
  firstBuy: hash,
}
if (process.env.OUT) fs.writeFileSync(process.env.OUT, `${JSON.stringify(out, null, 2)}\n`)
console.log(JSON.stringify(out, null, 2))
console.log(`spent ${formatEther(start - (await publicClient.getBalance({ address: me })))}`)
console.log(failed === 0 ? 'all checks passed' : `${failed} check(s) failed`)
process.exit(failed === 0 ? 0 : 1)
