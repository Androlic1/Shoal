// Drives the site in a real browser against the local copy of BNB Chain that
// scripts/local.ts sets up (rounds 1 bought, 2 failed, 3 ready, 4 open, 5 open and paid in test dollars,
// 6 open for invited wallets only, 7 bought with claims that open an hour after the buy, 8 bought and paid in
// three parts an hour apart, 9 open by private invitation).
//   URL=http://127.0.0.1:5173 node web/test/ui.mjs
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { createWalletClient, decodeFunctionResult, encodeFunctionData, http, keccak256, parseAbi, toHex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
const { chromium } = createRequire(import.meta.url)('playwright')
// The demo wallets' addresses, from the keys the local chain was set up with.
const local = JSON.parse(readFileSync(new URL('../src/deployments/local.generated.json', import.meta.url), 'utf8'))
const demo = local.demo.wallets.map((k) => privateKeyToAccount(k).address)
const rpcFull = async (method, params = []) => {
  const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
  return await r.json()
}
const rpc = async (method, params = []) => (await rpcFull(method, params)).result
// OpenFour's Core, and whether a plain buy of a token straight from it would go through now.
const coreAbi = parseAbi([
  'function openFourCore() view returns (address)',
  'function buyByBudget(address token, uint256 maxPayAmount, uint256 minAmountOut, uint256 options, bytes proof) payable',
])
const directBuy = async (token) => {
  const found = await rpc('eth_call', [{ to: local.registry, data: encodeFunctionData({ abi: coreAbi, functionName: 'openFourCore' }) }, 'latest'])
  const core = decodeFunctionResult({ abi: coreAbi, functionName: 'openFourCore', data: found })
  const value = 2_000_000_000_000_000n
  const data = encodeFunctionData({ abi: coreAbi, functionName: 'buyByBudget', args: [token, value, 0n, 0n, '0x'] })
  const answer = await rpcFull('eth_call', [{ from: demo[0], to: core, data, value: `0x${value.toString(16)}` }, 'latest'])
  return answer.error === undefined
}

/// A new wallet takes this many tickets of a round, sent straight to the contract: a backer the test does not drive in the browser.
const ticketsAbi = parseAbi(['function buyTickets(uint256 id, uint256[] commitments) payable'])
const takeTickets = async (id, n) => {
  const account = privateKeyToAccount(generatePrivateKey())
  await rpc('anvil_setBalance', [account.address, '0x16345785d8a0000'])
  const wallet = createWalletClient({ account, transport: http(RPC) })
  const commitments = Array.from({ length: n }, () => BigInt(generatePrivateKey()) >> 8n)
  const hash = await wallet.sendTransaction({
    chain: null,
    to: local.shoal,
    value: 2_000_000_000_000_000n * BigInt(n),
    data: encodeFunctionData({ abi: ticketsAbi, functionName: 'buyTickets', args: [BigInt(id), commitments] }),
    gas: 3_000_000n,
  })
  for (let i = 0; i < 60; i++) {
    const receipt = await rpc('eth_getTransactionReceipt', [hash])
    if (receipt) {
      if (receipt.status !== '0x1') throw new Error(`A backer's purchase of round ${id} failed.`)
      return
    }
    await new Promise((r) => setTimeout(r, 500))
  }
  throw new Error(`A backer's purchase of round ${id} was not mined.`)
}

/// A new invitation code, as the Invitations page writes one: of a person the test does not drive in the browser.
const newCode = () => {
  const body = (BigInt(generatePrivateKey()) >> 8n).toString(36)
  return `shoal-invite-${body}-${(BigInt(keccak256(toHex(`shoal.invitation-code:${body}`))) % 36n ** 4n).toString(36).padStart(4, '0')}`
}

const URL_ = process.env.URL ?? 'http://127.0.0.1:5173'
const RPC = process.env.RPC ?? 'http://127.0.0.1:8547'
const coinOf = async (address) => {
  const r = await fetch(RPC, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getBalance', params: [address, 'latest'] }),
  })
  return BigInt((await r.json()).result)
}
const SHOTS = process.env.SHOTS
let failures = 0
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`)
  if (!ok) failures++
}

const browser = await chromium.launch()
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true })
await context.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => undefined)
const errors = []
const watch = (p) => {
  p.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  p.on('console', (m) => m.type() === 'error' && errors.push(`console: ${m.text().slice(0, 300)}`))
  p.setDefaultTimeout(60_000)
  return p
}
// The page the helpers below drive. A part of the test that needs a browser of its own puts its page here for as long as it runs.
let page = watch(await context.newPage())
const go = async (route) => {
  await page.goto(`${URL_}/#${route}`)
  await page.waitForLoadState('domcontentloaded')
}
const shot = async (name) => SHOTS && (await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true }))
const toast = (text) => page.locator('.toast', { hasText: text }).first().waitFor({ timeout: 120_000 })
// The controls for one claim at a time are folded away where the page offers every part at once.
const byPart = async () => {
  const fold = page.locator('details[data-testid="by-part"]')
  if ((await fold.count()) && !(await fold.evaluate((d) => d.open))) await fold.locator('summary').first().click()
}
const useDemo = async (i) => {
  if (await page.getByTestId('account').count()) {
    await page.getByTestId('account').click()
    await page.getByRole('button', { name: 'Disconnect' }).click()
  }
  await page.getByTestId('connect').click()
  await page.getByTestId(`demo-wallet-${i}`).click()
  await page.getByTestId('account').waitFor()
}

try {
  // ---- home
  await go('/')
  await page.getByTestId('rounds').waitFor()
  {
    // Rounds that hold tickets and still sell them or wait for their buy come first, then rounds that bought, then
    // round 6, which is open and has no ticket yet; the one that closed without a buy is folded away with the older ones.
    const cards = () => page.locator('[data-testid^="round-card-"]').evaluateAll((els) => els.map((e) => Number(e.getAttribute('data-testid').split('-').pop())))
    const first = await cards()
    check(
      'The home page shows open rounds with tickets first, then rounds that bought, then an open round nobody has joined',
      first.length === 8 && !first.includes(2) && [9, 5, 4, 3].every((id) => first.indexOf(id) < first.indexOf(8)) && [8, 7, 1].every((id) => first.indexOf(id) < first.indexOf(6)),
      first.join(' '),
    )
    check(
      'It says that an older round is not shown, and why',
      /1 older round is not shown: rounds that closed without a buy/.test(await page.getByTestId('rounds-older').innerText()),
    )
    await page.getByTestId('rounds-all').click()
    check('Show older brings it back', (await cards()).length === 9 && (await page.getByTestId('rounds-all').innerText()) === 'Hide older')
    await page.getByTestId('rounds-all').click()
    await page.evaluate(() => window.scrollTo(0, 0))
  }
  check(
    'The home page presents the sealed launch',
    (await page.getByTestId('launch-card').innerText()).includes('nobody buys it before its opening round does') &&
      (await page.getByTestId('launch-guide-link').getAttribute('href')) === '#/launch',
  )
  check(
    'The first screen says what Shoal is in one line and offers the live demo and a new round',
    (await page.getByTestId('lead').innerText()).split('. ').length === 1 &&
      (await page.getByTestId('hero-demo').innerText()) === 'Watch a whole round run, live' &&
      (await page.getByTestId('hero-demo').getAttribute('href')) === '#/demo' &&
      (await page.getByTestId('hero-new').innerText()) === 'Open a round' &&
      (await page.getByTestId('hero-new').getAttribute('href')) === '#/new',
    await page.getByTestId('lead').innerText(),
  )
  check(
    "The hero's primary button is the live demo, and it comes first",
    (await page.locator('.hero .btn.primary').count()) === 1 &&
      (await page.locator('.hero .btn.primary').getAttribute('data-testid')) === 'hero-demo' &&
      (await page.locator('.hero .row .btn').first().getAttribute('data-testid')) === 'hero-demo',
  )
  check(
    'On a network with a Rosters contract the home page says in one sentence what a roster is for, and links the page',
    (await page.getByTestId('home-rosters').innerText()).includes('so the launcher cannot hand the first buy to wallets of their own.') &&
      (await page.getByTestId('home-rosters').locator('a[href="#/rosters"]').innerText()) === 'How rosters work' &&
      (await page.getByTestId('home-rosters-round').count()) === 0,
    await page.getByTestId('home-rosters').innerText(),
  )
  {
    // A word of the site's own is explained where it stands: on focus, and gone again when the focus leaves.
    const term = page.getByTestId('lead').locator('button.term[data-term="round"]')
    const tip = page.locator(`[id="${await term.getAttribute('aria-describedby')}"]`)
    const before = await tip.isVisible()
    await term.focus()
    const shown = (await tip.isVisible()) && (await tip.innerText()).includes('a pool that makes one buy for everyone in it')
    await term.blur()
    check('The word "round" is explained on focus and not before', !before && shown && !(await tip.isVisible()))
  }
  {
    // The same site without a Rosters contract: the address is taken out of the page's code as it is served. No node is asked.
    const other = await browser.newContext({ viewport: { width: 390, height: 844 } })
    let taken = 0
    await other.route(/^https:/, (r) => r.abort())
    const there = await other.newPage()
    await there.goto(`${URL_}/?net=bscTestnet#/`)
    await there.getByTestId('hero-demo').waitFor()
    const text = async (id) => (await there.getByTestId(id).innerText()).replace(/\s+/g, ' ').trim()
    check(
      'On the test network the hero leads with the demo, then the sealed launch by its round',
      (await there.locator('.hero .btn.primary').getAttribute('data-testid')) === 'hero-demo' && /^See the sealed launch, round \d+$/.test(await text('hero-launch')),
      await text('hero-launch'),
    )
    check(
      'Where a launch was bound to a roster, the home page links its round',
      /^See one: round \d+$/.test(await text('home-rosters-round')) && /^#\/round\/\d+$/.test(await there.getByTestId('home-rosters-round').getAttribute('href')),
    )
    {
      // Each button of the hero is whole and inside the hero, with its words inside it, on a line of its own.
      const boxes = await there.locator('.hero .row .btn').evaluateAll((els) =>
        els.map((e) => {
          const b = e.getBoundingClientRect()
          const hero = e.closest('.hero').getBoundingClientRect()
          return {
            left: b.left,
            right: b.right,
            top: b.top,
            inside: b.left >= hero.left && b.right <= hero.right && b.bottom <= hero.bottom,
            cut: e.scrollWidth > e.clientWidth + 1,
          }
        }),
      )
      const wide = await there.evaluate(() => ({ page: document.documentElement.scrollWidth, screen: document.documentElement.clientWidth }))
      check(
        'On a 390 px phone nothing in the hero is cut off or overflows, and each button has a line of its own',
        boxes.length === 3 &&
          boxes.every((b) => b.inside && !b.cut && b.left >= 0 && b.right <= 390) &&
          boxes.every((b, i) => i === 0 || b.top > boxes[i - 1].top) &&
          wide.page <= wide.screen,
        `${boxes.map((b) => `${Math.round(b.left)}-${Math.round(b.right)}`).join(', ')}; ${wide.page} px of content on ${wide.screen} px`,
      )
    }
    const bare = await other.newPage()
    await bare.route(/\/assets\/.*\.js$/, async (r) => {
      const answer = await r.fetch()
      const code = await answer.text()
      taken += code.match(/rosters:[`"']0x/g)?.length ?? 0
      await r.fulfill({ response: answer, body: code.replace(/rosters:([`"'])0x/g, 'rostersTakenOut:$10x') })
    })
    await bare.goto(`${URL_}/?net=bscTestnet#/`)
    await bare.getByTestId('hero-demo').waitFor()
    check(
      'On a network without a Rosters contract the home page says nothing of rosters',
      taken > 0 && (await bare.getByTestId('home-rosters').count()) === 0,
      `${taken} taken out`,
    )
    await other.close()
  }
  {
    const button = await page.getByTestId('hero-new').boundingBox()
    check('Both buttons are on the first screen', button !== null && button.y + button.height < 900, `${Math.round(button?.y ?? 0)} px down`)
  }
  check('The card of a round for invited wallets says so', (await page.getByTestId('invited-mark-6').innerText()).includes('invited wallets only'))
  check('The card of a round that keeps its shares back says for how long', (await page.getByTestId('delay-mark-7').innerText()).includes('1 hour after the buy'))
  check('The card of a round that pays in parts says in how many', (await page.getByTestId('parts-mark-8').innerText()).includes('paid in 3 parts'))
  check('The card of a round by private invitation says so', (await page.getByTestId('invitation-mark-9').innerText()).includes('by private invitation'))
  check(
    'A round on neither term carries neither mark',
    (await page
      .getByTestId('round-card-4')
      .locator('[data-testid^="invited-mark-"], [data-testid^="delay-mark-"], [data-testid^="parts-mark-"], [data-testid^="invitation-mark-"]')
      .count()) === 0,
  )
  await shot('home')

  // ---- an open round: take tickets
  await useDemo(0)
  await go('/round/4')
  await page.getByTestId('buy-panel').waitFor()
  const before = Number(await page.getByTestId('tickets-sold').innerText())
  await page.getByRole('button', { name: 'One ticket more' }).click()
  check('The stepper counts to two', (await page.getByTestId('count').innerText()) === '2')
  await page.getByTestId('quote').waitFor()
  check("OpenFour's price is shown against the limit", (await page.getByTestId('quote').innerText()).includes('each ticket would get about'))
  await page.getByTestId('buy').click()
  await toast('You hold 2 more tickets')
  await page.waitForFunction((n) => Number(document.querySelector('[data-testid="tickets-sold"]')?.textContent) === n, before + 2)
  check('Two tickets are added to the round', true)
  await page.getByTestId('my-tickets').waitFor()
  check('The wallet sees its own two tickets', (await page.getByTestId('my-tickets').innerText()).startsWith('2'))
  await shot('round-open')

  // ---- a ready round: anyone makes the buy
  await go('/round/3')
  await page.getByTestId('run-panel').waitFor()
  await page.getByTestId('run').click()
  await toast('The buy is made')
  await page.getByTestId('spend-panel').waitFor()
  check('After the buy the round offers claims', (await page.getByTestId('share').innerText()).includes('HALO'))

  // ---- a bought round: claim to a new wallet through the relayer
  await go('/round/1')
  await page.getByTestId('spend-panel').waitFor()
  await page.getByTestId('ticket-status').waitFor()
  check('A bought round keeps its terms one press away', (await page.getByTestId('terms').count()) === 1 && !(await page.getByTestId('wallet-count').isVisible()))
  await page.getByTestId('terms').locator('summary').click()
  check('A bought round says how many wallets were in it', /wallets? took this round's \d+ tickets/.test(await page.getByTestId('wallet-count').innerText()))
  check('Demo wallet 1 holds three unclaimed tickets in round 1', /3 ticket.*3 still/s.test(await page.getByTestId('ticket-status').innerText()))
  check('Claiming is blocked until a destination is set', await page.getByTestId('spend').isDisabled())
  await page.getByTestId('make-fresh').click()
  const fresh = (await page.getByTestId('fresh-address').innerText()).trim()
  check('A new wallet is made', /^0x[0-9a-fA-F]{40}$/.test(fresh))
  check('Claiming waits until the key is saved', await page.getByTestId('spend').isDisabled())
  await page.getByTestId('saved').check()
  await page.getByRole('button', { name: 'One claim fewer' }).click()
  await page.getByRole('button', { name: 'One claim fewer' }).click()
  await page.waitForFunction(() => document.querySelector('[data-testid="gift-terms"]')?.textContent?.includes('The relayer adds'))
  await page.waitForFunction(() => /%/.test(document.querySelector('[data-testid="fee-share"]')?.textContent ?? ''))
  check(
    "The relayer's fee is stated in tokens and as a share of the claim before the claim is made",
    /^[\d.,]+ HALO, 1%$/.test(await page.getByTestId('fee-share').innerText()) &&
      /[\d.]+% of the claim: [\d.]+% with its fee/.test(await page.getByTestId('gift-terms').innerText()),
    `${await page.getByTestId('fee-share').innerText()}; ${await page.getByTestId('gift-terms').innerText()}`,
  )
  check('The relayer prices a gift of coin for the new address', await page.getByTestId('gift').isChecked())
  check('The new address holds no coin before the claim', (await coinOf(fresh)) === 0n)
  await shot('round-claim')
  await page.getByTestId('spend').click()
  await toast('1 ticket claimed')
  check('One ticket is claimed through the relayer', (await page.getByTestId('done').locator('li').count()) === 1)
  check('The new address now holds coin for fees, never funded by its owner', (await coinOf(fresh)) >= 20_000_000_000_000n)
  await page.waitForFunction(() => /2 still/.test(document.querySelector('[data-testid="ticket-status"]')?.textContent ?? ''))
  check('Two tickets remain to claim', true)

  // ---- one of them is handed to the relayer, to send at a moment of its own choosing
  await page.getByRole('button', { name: 'One claim fewer' }).click()
  await page.getByTestId('later').check()
  check('A held claim is spread over the longest time the relayer offers, up to an hour, unless another is picked', (await page.getByTestId('later-within').inputValue()) === '600')
  await page.getByTestId('later-within').selectOption('120')
  check('The form says what holding a claim does', (await page.getByTestId('later-terms').innerText()).includes('picks at random'))
  const handed = Date.now()
  await page.getByTestId('spend').click()
  await page.getByTestId('waiting').locator('li').first().waitFor({ timeout: 120_000 })
  check('The relayer holds the claim and nothing is sent yet', (await page.getByTestId('done').locator('li').count()) === 1)
  check(
    'The held ticket is not offered again',
    /\b1\b/.test(await page.getByTestId('spend').innerText()) || (await page.getByRole('button', { name: 'One claim fewer' }).count()) === 0,
  )
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="waiting"] li').length === 0, null, { timeout: 180_000 })
  check('The relayer sends it', (await page.getByTestId('done').locator('li').count()) === 2, (await page.locator('.toast').allInnerTexts()).join(' | '))
  check('It is sent later, within the time chosen', Date.now() - handed >= 15_000 && Date.now() - handed <= 150_000, `${Math.round((Date.now() - handed) / 1000)} s`)
  await page.waitForFunction(() => /1 still/.test(document.querySelector('[data-testid="ticket-status"]')?.textContent ?? ''))
  await page.getByTestId('later').uncheck()

  // ---- the same round: claim straight to the connected wallet shows the warning
  await page.getByTestId('dest-self').click()
  check('Claiming to the paying wallet warns about the link', await page.getByTestId('self-warning').isVisible())
  await page.getByTestId('dest-paste').click()
  await page.getByTestId('paste-address').fill('not an address')
  check('A bad address is refused', await page.getByTestId('spend').isDisabled())
  await page.getByTestId('paste-address').fill('0x00000000000000000000000000000000000000Aa')
  check('An address with a wrong checksum is refused, with the reason', (await page.getByTestId('paste-error').innerText()).includes('checksum'))
  await page.getByTestId('paste-address').fill('0x00000000000000000000000000000000000000aa')
  await page.getByTestId('via-direct').click()
  await page.getByTestId('spend').click()
  await toast('1 ticket claimed')
  await page.waitForFunction(() => /0 still/.test(document.querySelector('[data-testid="ticket-status"]')?.textContent ?? ''))
  check('The last one is claimed directly', true)

  // ---- the audit, in the browser
  await page.getByTestId('audit').click()
  await page.getByTestId('audit-result').waitFor()
  {
    const audit = await page.getByTestId('audit-panel').innerText()
    check(
      'The checks give amounts in whole tokens with the token named, not in raw units',
      /[\d,]+(\.\d+)? HALO per ticket against a limit of [\d,]+(\.\d+)? HALO\./.test(audit) &&
        /Holds [\d,.]+ BNB, owes [\d,.]+ BNB over \d+ rounds\./.test(audit) &&
        !/\d{12,} (per ticket|wei)/.test(audit),
      audit.match(/[^\n]*per ticket[^\n]*/)?.[0] ?? '',
    )
  }
  check(
    'Before the observer is run, the round says a receiving address is a guess among its tickets, not a flat no',
    (await page.getByTestId('behind-receiver').innerText()).trim() === "A guess among the round's tickets",
    await page.getByTestId('behind-receiver').innerText(),
  )
  await page.getByTestId('observe').click()
  const sawProgress = await page
    .getByTestId('observe-progress')
    .waitFor({ timeout: 10_000 })
    .then(
      () => true,
      () => false,
    )
  await page.getByTestId('observe-result').waitFor({ timeout: 120_000 })
  check('The observer shows what it is doing while it works', sawProgress)
  {
    const verdict = (await page.getByTestId('observe-verdict').innerText()).replace(/\s+/g, ' ').trim()
    const size = await page.getByTestId('observe-verdict').evaluate((e) => parseFloat(getComputedStyle(e).fontSize))
    check(
      'The observer leads with one large headline: how many receiving addresses can be tied to a paying wallet',
      /^1 of \d+ receiving addresses can be tied to a paying wallet$/.test(verdict) &&
        size >= 19 &&
        (await page.getByTestId('observe-result').locator(':scope > *').first().getAttribute('data-testid')) === 'observe-verdict',
      `${verdict}, ${size} px`,
    )
    const fold = page.getByTestId('observe-all')
    check(
      'Everything else it found is folded away until asked for, and still in the page',
      (await fold.locator('summary').innerText()) === 'Everything the observer found' &&
        !(await fold.evaluate((d) => d.open)) &&
        (await page.getByTestId('observe-guess').isVisible()) &&
        !(await page.getByTestId('observe-receivers').isVisible()) &&
        (await fold.getByTestId('observe-receivers').count()) === 1,
    )
    await fold.locator('summary').click()
  }
  const observed = await page.getByTestId('observe-result').innerText()
  check(
    'The observer ties the directly sent claim to its wallet, and not the relayed ones',
    /^1 of \d+ receiving addresses can be tied/.test(observed) && observed.includes('the paying wallet sent the claim itself'),
    observed.slice(0, 90),
  )
  // Six claims by now: three made when the chain was set up, and this wallet's three. Five receiving addresses; only this
  // wallet's directly sent claim is tied, and none of the others has done anything since.
  const text = async (id) => (await page.getByTestId(id).innerText()).replace(/\s+/g, ' ').trim()
  check(
    'It keeps apart the tied, those that acted, and those that did nothing yet',
    (await text('observe-receivers')) === '5 receiving addresses: 1 tied to a paying wallet; 0 have acted since and are not tied; 4 have done nothing yet: nothing to test.',
    await text('observe-receivers'),
  )
  check(
    'With every untied address inert, the headline says there is nothing to test yet',
    (await text('observe-headline')).startsWith('None of the 4 receiving addresses that are not tied has done anything since it was paid: there is nothing to test yet'),
    await text('observe-headline'),
  )
  check(
    'It reports owner groups by first funding, and what it could not read',
    /3 paying wallets, no two tied by first funding\. The first funding of 3 could not be read; nothing is assumed about them\./.test(await text('observe-groups')),
    await text('observe-groups'),
  )
  check(
    'The guess is given by wallet and by owner group, each against a blind guess of its own kind',
    /the best guess at the paying wallet is right [\d.]+% of the time, where a blind guess among the 3 wallets is right 33\.3%; the best guess at the owner group is right [\d.]+%, where a blind guess among the 3 groups is right 33\.3%\./.test(
      await text('observe-guess'),
    ),
    await text('observe-guess'),
  )
  check(
    'It counts the claims by relayer and by gift',
    /Of 6 claims: 5 through relayer 0x[0-9a-fA-F]+…[0-9a-fA-F]+ ?, 1 sent directly; \d with a gift of coin, \d without a gift of coin\./.test(await text('observe-splits')),
    await text('observe-splits'),
  )
  check(
    'The one claim sent directly is a lead of its own',
    (await text('observe-split-leads')).includes('the only claim of 6 sent directly, without a relayer'),
    await text('observe-split-leads'),
  )
  check(
    'The round then shows the measured figure next to the guess',
    /A guess among the round's tickets Measured here: the best guess is right [\d.]+% of the time by wallet \(blind: 33\.3%\) and [\d.]+% by owner group \(blind: 33\.3%\); 1 of 5 receiving addresses tied outright by how they were used\./.test(
      await text('behind-receiver'),
    ),
    await text('behind-receiver'),
  )
  check('The round passes its checks in the browser', (await page.getByTestId('audit-result').innerText()).startsWith('All '))
  await shot('round-audit')

  // ---- a failed round: the payment comes back
  await go('/round/2')
  await page.getByTestId('refund-panel').waitFor()
  await page.getByTestId('ticket-status').waitFor()
  check(
    'A failed round asks for no ticket key and no proof, and says anyone may send the refund',
    (await page.getByTestId('unlock').count()) === 0 &&
      (await page.getByTestId('spend-panel').count()) === 0 &&
      (await page.getByTestId('refund-anyone').innerText()).includes('Anyone can send'),
  )
  // The browser loses the ticket key: the refund needs none of it.
  const kept = await page.evaluate(() => {
    const keys = Object.keys(localStorage).filter((k) => k.startsWith('shoal.vault.'))
    const out = keys.map((k) => [k, localStorage.getItem(k)])
    for (const k of keys) localStorage.removeItem(k)
    return out
  })
  await go('/')
  await go('/round/2')
  await page.getByTestId('ticket-status').waitFor()
  const payer = await page.getByTestId('refund-amount').locator('[title]').first().getAttribute('title')
  const coinBefore = await coinOf(payer)
  await page.getByTestId('refund').click()
  await toast('2 tickets paid back')
  await page.getByTestId('done').waitFor()
  const gained = (await coinOf(payer)) - coinBefore
  check(
    'A failed round pays the wallet its two tickets back, with the ticket key gone from the browser',
    kept.length > 0 && (await page.getByTestId('refund').count()) === 0 && gained > 3_900_000_000_000_000n && gained <= 4_000_000_000_000_000n,
    `${gained} wei`,
  )
  await page.evaluate((entries) => entries.forEach(([k, v]) => localStorage.setItem(k, v)), kept)
  await go('/')
  await go('/round/2')
  await page.getByTestId('refund-none').waitFor()
  check('A wallet that was paid back has nothing more to take', true)

  // ---- a wallet with no ticket
  await useDemo(2)
  await go('/round/2')
  await page.getByTestId('refund-none').waitFor()
  check('A wallet that bought nothing in a failed round is told so', (await page.getByTestId('refund').count()) === 0)

  // ---- a backer pass: made by one wallet, checked by the contract
  await useDemo(1)
  await go('/pass')
  await page.getByTestId('pass-round').fill('1')
  await page.getByTestId('pass-holder').fill('0x00000000000000000000000000000000000000bb')
  await page.getByTestId('pass-make').click()
  await page.getByTestId('pass-text').waitFor({ timeout: 120_000 })
  const pass = await page.getByTestId('pass-text').inputValue()
  await page.getByTestId('check-text').fill(pass)
  await page.getByTestId('check').click()
  await page.getByTestId('verdict').waitFor()
  check('The contract accepts the pass', (await page.getByTestId('verdict').innerText()).includes('A valid pass'))
  const forged = JSON.stringify({ ...JSON.parse(pass), holder: '0x00000000000000000000000000000000000000cc' })
  await page.getByTestId('check-text').fill(forged)
  await page.getByTestId('check').click()
  await page.waitForFunction(() => document.querySelector('[data-testid="verdict"]')?.textContent?.includes('Not a valid pass'))
  check('A pass with another holder written in is refused', true)
  await page.getByTestId('check-text').fill('{"kind":"nonsense"}')
  check('Text that is no pass cannot be checked', await page.getByTestId('check').isDisabled())
  await shot('pass')

  // ---- a disclosure: one ticket opened by its holder, checked against the contract
  await useDemo(0)
  await go('/disclose')
  await page.getByTestId('disclose-round').fill('1')
  await page.getByTestId('disclose-note').fill('For the auditor')
  await page.getByTestId('disclose-find').click()
  await page.getByTestId('disclose-list').waitFor()
  check('The wallet sees its three paid-out tickets of round 1', (await page.getByTestId('disclose-list').locator('li').count()) === 3)
  await page.getByTestId('disclose-list').locator('button').first().click()
  await page.getByTestId('disclosure-text').waitFor()
  const disclosure = await page.getByTestId('disclosure-text').inputValue()
  await page.getByTestId('disclosure-check-text').fill(disclosure)
  await page.getByTestId('disclosure-check').click()
  await page.getByTestId('disclosure-verdict').waitFor()
  const verdictText = await page.getByTestId('disclosure-verdict').innerText()
  check(
    'The contract confirms the payer and where the payout went',
    verdictText.includes('Confirmed by the contract') && verdictText.includes('was paid for by') && verdictText.includes('For the auditor'),
  )
  const wrong = JSON.parse(disclosure)
  wrong.ticketSecret = '0x' + 'ab'.repeat(32)
  await page.getByTestId('disclosure-check-text').fill(JSON.stringify(wrong))
  await page.getByTestId('disclosure-check').click()
  await page.waitForFunction(() => document.querySelector('[data-testid="disclosure-verdict"]')?.textContent?.includes('no such ticket'))
  check('A made-up ticket secret is refused', true)
  await go('/round/4')
  await go('/disclose')
  await page.getByTestId('disclose-round').fill('4')
  await page.getByTestId('disclose-find').click()
  await page.getByTestId('disclose-list').waitFor()
  check('A ticket that is not paid out cannot be opened', await page.getByTestId('disclose-list').locator('button').first().isDisabled())
  await shot('disclose')

  // ---- a round paid in another asset, with a limit of two tickets a wallet
  await useDemo(0)
  await go('/round/5')
  await page.getByTestId('buy-panel').waitFor()
  check('A round priced in dollars shows its tickets in dollars', /5 tUSD/.test(await page.getByTestId('buy-panel').innerText()))
  check('The round says how many tickets a wallet may take', (await page.getByTestId('wallet-limit').innerText()).includes('at most 2 tickets'))
  {
    const sold = Number(await page.getByTestId('tickets-sold').innerText())
    await page.getByRole('button', { name: 'One ticket more' }).click()
    check('The stepper stops at the wallet limit', await page.getByRole('button', { name: 'One ticket more' }).isDisabled())
    await page.getByTestId('buy').click()
    await toast('You hold 2 more tickets')
    await page.waitForFunction((n) => Number(document.querySelector('[data-testid="tickets-sold"]')?.textContent) === n, sold + 2)
    check('Two tickets are paid in dollars after the wallet allows it', true)
    await page.waitForFunction(() => document.querySelector('[data-testid="buy-panel"]')?.textContent?.includes('reached this round'))
    check('A wallet at its limit is told so', true)
    await shot('round-dollars')
  }
  await useDemo(1)
  await go('/round/5')
  await page.getByTestId('short-of-quote').waitFor()
  check('A wallet without test dollars is told so and offered some', await page.getByTestId('mint').isVisible())
  await page.getByTestId('mint').click()
  await toast('1,000 more test dollars')
  await page.getByTestId('short-of-quote').waitFor({ state: 'detached' })
  await page.getByTestId('buy').click()
  await toast('You hold 2 more tickets')
  check('With test dollars from the button the wallet takes its tickets', true)

  // ---- a round for invited wallets only
  await useDemo(1)
  await go('/round/6')
  await page.getByTestId('buy-panel').waitFor()
  check('The round says it is for invited wallets, and how many', (await page.getByTestId('invited-line').innerText()).includes('Invited wallets only: 2 invited'))
  await page.getByTestId('invited-status').waitFor()
  check('A wallet that is not invited is told so', (await page.getByTestId('invited-status').innerText()).includes('is not invited'))
  check('It cannot press the buy, and the button says why', (await page.getByTestId('buy').isDisabled()) && (await page.getByTestId('buy').innerText()).includes('Not invited'))
  check('It is not offered the list to add to', (await page.getByTestId('invite-panel').count()) === 0)
  await shot('round-not-invited')
  await useDemo(2)
  await go('/round/6')
  await page.getByTestId('invited-status').waitFor()
  check('An invited wallet is told it is invited', (await page.getByTestId('invited-status').innerText()).includes('is invited'))
  await page.getByTestId('buy').click()
  await toast('You hold 1 more ticket')
  await page.waitForFunction(() => Number(document.querySelector('[data-testid="tickets-sold"]')?.textContent) === 1)
  check('The invited wallet takes a ticket', true)
  // The opener widens the list, and the wallet that was turned away buys.
  await useDemo(0)
  await go('/round/6')
  await page.getByTestId('invite-panel').waitFor()
  await page.getByTestId('invite-more').fill('nobody')
  check(
    'The opener cannot add something that is not an address',
    (await page.getByTestId('invite-send').isDisabled()) && (await page.getByTestId('invite-bad').innerText()).includes('nobody'),
  )
  await page.getByTestId('invite-more').fill(`${demo[1]}, ${demo[1].toLowerCase()}`)
  check('A wallet named twice is counted once', (await page.getByTestId('invite-send').innerText()).includes('Invite 1 wallet'))
  await page.getByTestId('invite-send').click()
  await toast('1 wallet named as invited')
  await page.waitForFunction(() => document.querySelector('[data-testid="invited-line"]')?.textContent?.includes('3 invited'))
  check('The opener adds a wallet and the round counts three invited', true)
  await useDemo(1)
  await go('/round/6')
  await page.getByTestId('invited-status').waitFor()
  check('The wallet that was turned away is now invited', (await page.getByTestId('invited-status').innerText()).includes('is invited'))
  await page.getByTestId('buy').click()
  await toast('You hold 1 more ticket')
  check('And it takes a ticket', true)

  // ---- a round by private invitation: the invited person makes a code, and takes tickets with a proof
  await useDemo(1)
  await go('/invite')
  await page.getByTestId('invitation-card').waitFor()
  if (await page.getByTestId('invitation-get').count()) await page.getByTestId('invitation-get').click()
  await page.getByTestId('my-invitation-code').waitFor()
  const code1 = (await page.getByTestId('my-invitation-code').innerText()).trim()
  check('The Invitations page gives a code that is not an address', /^shoal-invite-[0-9a-z]+-[0-9a-z]{4}$/.test(code1) && !code1.includes('0x'), code1)
  await page.getByText('Pay from another wallet than this one').click()
  await page.getByTestId('invitation-key-show').click()
  const key1 = (await page.getByTestId('my-invitation-key').innerText()).trim()
  check('It shows the key of the invitation only when asked', /^0x[0-9a-f]{64}$/.test(key1))
  await shot('invite')
  await go('/round/9')
  await page.getByTestId('buy-panel').waitFor()
  check(
    'The round says it is by private invitation, and that an invitation names no wallet',
    /By invitation only: 2 private invitations\. A private invitation names no wallet/.test(await page.getByTestId('invitations-line').innerText()),
    await page.getByTestId('invitations-line').innerText(),
  )
  await page.getByTestId('invitation-check').click()
  await page.getByTestId('invitation-result').waitFor()
  check('A wallet whose code is listed is told so', (await page.getByTestId('invitation-result').innerText()).includes("is on this round's list"))
  check('Its button says the tickets are taken with the invitation', (await page.getByTestId('buy').innerText()).includes('Take 1 ticket with my invitation'))
  await page.getByTestId('buy').click()
  await toast('You hold 1 more ticket')
  await page.waitForFunction(() => Number(document.querySelector('[data-testid="tickets-sold"]')?.textContent) === 2)
  check('It takes a ticket with a proof made in the browser', true)
  await shot('round-invitation')
  await useDemo(2)
  await go('/round/9')
  await page.getByTestId('invitation-check').click()
  await page.getByTestId('invitation-result').waitFor()
  check('A wallet that used its invitation before can take more', (await page.getByTestId('invitation-result').innerText()).includes('this wallet has used it before'))
  await useDemo(0)
  await go('/invite')
  if (await page.getByTestId('invitation-get').count()) await page.getByTestId('invitation-get').click()
  await page.getByTestId('my-invitation-code').waitFor()
  const code0 = (await page.getByTestId('my-invitation-code').innerText()).trim()
  check('Another wallet gets another code', /^shoal-invite-/.test(code0) && code0 !== code1)
  await go('/round/9')
  await page.getByTestId('invitation-check').click()
  await page.getByTestId('invitation-result').waitFor()
  check(
    'A wallet whose code is not listed is told so, shown its code to send, and cannot press the buy',
    (await page.getByTestId('invitation-result').innerText()).includes("not on this round's list") &&
      (await page.getByTestId('invitation-code').innerText()).trim() === code0 &&
      (await page.getByTestId('buy').isDisabled()),
  )
  await page.getByText('Use an invitation made with another wallet').click()
  await page.getByTestId('invitation-key').fill(key1)
  await page.getByTestId('invitation-check').click()
  await page.getByTestId('invitation-result').waitFor()
  check(
    'An invitation handed to a second wallet is refused: it serves one wallet in a round',
    (await page.getByTestId('invitation-result').innerText()).includes('already used by another wallet'),
    await page.getByTestId('invitation-result').innerText(),
  )

  // ---- opening a round
  await useDemo(1)
  await go('/new')
  await page.getByTestId('token-status').waitFor()
  check('OpenFour confirms the suggested token', (await page.getByTestId('token-status').innerText()).includes('is trading on OpenFour'))
  check(
    'The form offers three kinds of round, the open one first',
    (await page.getByTestId('presets').locator('button').count()) === 3 && (await page.getByTestId('preset-open').getAttribute('aria-selected')) === 'true',
  )
  {
    const seen = async (id) => page.getByTestId(id).isVisible()
    check(
      'An open round asks for the token, the ticket size and how long tickets are sold, and nothing else',
      (await seen('token-choice')) &&
        (await seen('size')) &&
        (await seen('sale')) &&
        !(await seen('min')) &&
        !(await seen('per-wallet')) &&
        !(await seen('invited')) &&
        !(await seen('parts')),
    )
    {
      // The token is one choice: each known token once, the picked one marked, and another token by its address.
      const offered = await page.getByTestId('token-suggestion').evaluateAll((els) => els.map((e) => e.getAttribute('title').toLowerCase()))
      check(
        'Each token is offered once, the picked one is marked, and the address field stays away until another token is asked for',
        offered.length === local.tokens.length &&
          new Set(offered).size === offered.length &&
          (await page.locator('[data-testid="token-suggestion"][aria-pressed="true"]').count()) === 1 &&
          (await page.locator('[data-testid="token-suggestion"][aria-pressed="true"]').getAttribute('title')).toLowerCase() === local.tokens[0].address.toLowerCase() &&
          (await page.getByTestId('token-other').getAttribute('aria-pressed')) === 'false' &&
          (await page.getByTestId('token').count()) === 0,
        offered.join(' '),
      )
      await page.getByTestId('token-other').click()
      check(
        'Another token shows the address field and unmarks the others',
        (await seen('token')) &&
          (await page.getByTestId('token').inputValue()) === '' &&
          (await page.locator('[data-testid="token-suggestion"][aria-pressed="true"]').count()) === 0 &&
          (await page.getByTestId('create-why').innerText()) === 'Enter the token address.',
      )
      await page.getByTestId('token-suggestion').first().click()
      await page.getByTestId('token-status').waitFor()
      check('Picking a token again puts the address field away', (await page.getByTestId('token').count()) === 0)
      // The test network's own list. Its page is drawn from the list alone, with no node to ask.
      const other = await browser.newContext({ viewport: { width: 1440, height: 900 } })
      await other.route(/^https:/, (r) => r.abort())
      const there = await other.newPage()
      await there.goto(`${URL_}/?net=bscTestnet#/new`)
      await there.getByTestId('token-choice').waitFor()
      const shown = await there
        .getByTestId('token-suggestion')
        .evaluateAll((els) => els.map((e) => ({ address: e.getAttribute('title'), text: e.innerText.replace(/\s+/g, ' ').trim() })))
      const listed = JSON.parse(readFileSync(new URL('../src/deployments/bscTestnet.json', import.meta.url), 'utf8')).tokens
      const symbolOf = (text) => text.split(' ')[0]
      const sharing = shown.filter((a) => shown.filter((b) => symbolOf(b.text) === symbolOf(a.text)).length > 1)
      check(
        'On the test network each token is offered once',
        shown.length === new Set(listed.map((t) => t.address.toLowerCase())).size && new Set(shown.map((t) => t.address.toLowerCase())).size === shown.length,
        shown.map((t) => t.text).join(' | '),
      )
      check(
        'Tokens that share a symbol are told apart by their addresses, and no two tiles read the same',
        sharing.every((t) => t.text.startsWith(`${symbolOf(t.text)} ${t.address.slice(0, 6)}…${t.address.slice(-4)}`)) && new Set(shown.map((t) => t.text)).size === shown.length,
        sharing.map((t) => t.text).join(' | '),
      )
      await other.close()
    }
    await shot('new-open')
    // Invited only: the list, the cap and the floor are on the form, already filled where a figure is needed.
    await page.getByTestId('preset-invited').click()
    await page.waitForFunction(() => document.querySelector('[data-testid="per-wallet"]')?.value === '3')
    check(
      'An invited round also shows the lists, the cap per wallet and the fewest wallets, filled in',
      (await seen('invited')) &&
        (await seen('invitation-codes')) &&
        (await page.getByTestId('per-wallet').inputValue()) === '3' &&
        (await page.getByTestId('min-wallets').inputValue()) === '2' &&
        !(await seen('min')) &&
        !(await seen('parts')),
    )
    await page.waitForFunction(() => document.querySelector('[data-testid="create-why"]')?.textContent?.includes('List the invited wallets or private codes: at least 2'))
    check('It cannot be opened with nobody invited, and says why', await page.getByTestId('create').isDisabled())
    await page.getByTestId('invited').fill(`${demo[1]}\n${demo[2]}`)
    await page.waitForFunction(() => !document.querySelector('[data-testid="create"]')?.disabled)
    check('The terms are read back before the button', /2 wallets, up to 3 each/.test(await page.getByTestId('summary').innerText()), await page.getByTestId('summary').innerText())
    await shot('new-invited')
    await page.getByTestId('create').click()
    await page.waitForURL(/#\/round\/\d+$/)
    await page.getByTestId('buy-panel').waitFor()
    check(
      'The invited-only choice opens a round for the listed wallets, capped per wallet, with a fewest number of wallets',
      (await page.getByTestId('invited-line').innerText()).includes('Invited wallets only: 2 invited') &&
        (await page.getByTestId('wallet-limit').innerText()).includes('at most 3 tickets') &&
        (await page.getByTestId('wallet-floor').innerText()).includes('at least 2 wallets (0 so far)'),
    )
    // Sealed launch: the form gives way to the guide.
    await go('/new')
    await page.getByTestId('preset-sealed').click()
    check(
      'The sealed-launch choice leads to the guide',
      (await page.getByTestId('sealed-guide').getAttribute('href')) === '#/launch' && (await page.getByTestId('round-form').count()) === 0,
    )
    await shot('new-sealed')
    // Open round: the defaults make a valid round as they stand.
    await page.getByTestId('preset-open').click()
    await page.getByTestId('token-status').waitFor()
    await page.waitForFunction(() => !document.querySelector('[data-testid="create"]')?.disabled)
    await page.getByTestId('create').click()
    await page.waitForURL(/#\/round\/\d+$/)
    await page.getByTestId('buy-panel').waitFor()
    check(
      'The open choice opens a round anyone can take tickets in, as it stands',
      (await page.getByTestId('invited-line').count()) === 0 &&
        (await page.getByTestId('invitations-line').count()) === 0 &&
        (await page.getByTestId('wallet-limit').count()) === 0 &&
        !(await page.getByTestId('buy').isDisabled()),
    )
    await go('/new')
    await page.getByTestId('token-status').waitFor()
    // Everything else is under Advanced.
    await page.getByTestId('advanced').click()
    check(
      'Advanced holds every other term: ticket counts, cap, floor, lists, wait, parts, runner, price limit',
      (await seen('min')) &&
        (await seen('max')) &&
        (await seen('per-wallet')) &&
        (await seen('min-wallets')) &&
        (await seen('invited')) &&
        (await seen('invitation-codes')) &&
        (await seen('claim-delay')) &&
        (await seen('parts')) &&
        (await seen('use-runner')) &&
        (await seen('limit')),
    )
  }
  await page.getByTestId('token-other').click()
  await page.getByTestId('token').fill('0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c')
  await page.waitForFunction(() => document.querySelector('[data-testid="token-status"]')?.textContent?.includes('does not know'))
  check('A token OpenFour does not know is refused in the form', await page.getByTestId('create').isDisabled())
  await page.getByRole('button', { name: 'A token trading on OpenFour' }).click()
  await page.getByTestId('token-status').waitFor()
  await page.getByTestId('min').fill('1')
  check('Fewer than two tickets is refused', await page.getByTestId('create').isDisabled())
  await page.getByTestId('min').fill('2')
  await page.getByTestId('per-wallet').fill('x')
  check('A wallet limit that is not a number is refused', await page.getByTestId('create').isDisabled())
  await page.getByTestId('per-wallet').fill('1')
  await page.getByTestId('min-wallets').fill('500')
  check('More wallets than the round has tickets is refused', await page.getByTestId('create').isDisabled())
  await page.getByTestId('per-wallet').fill('')
  await page.getByTestId('min-wallets').fill('2')
  check(
    'A fewest-wallets rule without a limit per wallet is refused, and says why',
    (await page.getByTestId('create').isDisabled()) && (await page.getByTestId('floor-needs-cap').isVisible()),
  )
  await page.getByTestId('per-wallet').fill('1')
  await page.getByTestId('use-runner').check()
  await page.getByTestId('min-wallets').fill('2')
  // The list of invited wallets and the wait before claims.
  await page.waitForFunction(() => document.querySelector('[data-testid="limit"]')?.value?.length > 0)
  check('With the terms in order the round can be opened', !(await page.getByTestId('create').isDisabled()))
  await page.getByTestId('invited').fill(`${demo[1]}\nnot-a-wallet\n${demo[2]}`)
  check(
    'A line that is not an address is named, and the round cannot be opened',
    (await page.getByTestId('create').isDisabled()) && /line 2, "not-a-wallet"/.test(await page.getByTestId('invited-bad').innerText()),
  )
  await page.getByTestId('invited').fill(`${demo[1]}, ${demo[1].toLowerCase()}`)
  check(
    'A list shorter than the fewest wallets is refused, and repeats are left out',
    (await page.getByTestId('create').isDisabled()) &&
      /1 wallet invited; 1 repeated entry left out.*at least 2 must be invited/s.test(await page.getByTestId('invited-count').innerText()),
    await page.getByTestId('invited-count').innerText(),
  )
  await page.getByTestId('invited').fill(`${demo[1]}\n${demo[2]},${demo[1]}`)
  check('A good list is counted', (await page.getByTestId('invited-count').innerText()).startsWith('2 wallets invited') && !(await page.getByTestId('create').isDisabled()))
  await page.getByTestId('invitation-codes').fill(`${code0}\nshoal-invite-abc-0000`)
  check(
    'A line that is not an invitation code is named, and the round cannot be opened',
    (await page.getByTestId('create').isDisabled()) && /line 2, "shoal-invite-abc-0000"/.test(await page.getByTestId('invitation-codes-bad').innerText()),
  )
  await page.getByTestId('invitation-codes').fill(`${code0}\n${code0}`)
  check(
    'A good code is counted, once',
    /^1 private invitation; 1 repeated entry left out/.test(await page.getByTestId('invitation-codes-count').innerText()) && !(await page.getByTestId('create').isDisabled()),
    await page.getByTestId('invitation-codes-count').innerText(),
  )
  check('A new round pays every share at once unless told otherwise', (await page.getByTestId('parts-hint').innerText()).includes('Every ticket claims its whole share at once'))
  await page.getByTestId('parts-8').click()
  await page.getByTestId('part-interval-2592000').click()
  await page.getByTestId('part-interval-604800').click()
  check(
    'The form says when the parts come',
    /comes in 8 equal parts: the first when claims open, then one every/.test(await page.getByTestId('parts-hint').innerText()),
    await page.getByTestId('parts-hint').innerText(),
  )
  await page.getByTestId('parts-2').click()
  await page.getByTestId('part-interval-3600').click()
  await page.getByTestId('claim-delay-3600').click()
  check('The form says what the wait is for', /No share can be claimed for 1 hour after the buy/.test(await page.getByTestId('claim-delay').locator('xpath=..').innerText()))
  await page.getByRole('button', { name: '2 min' }).click()
  await page.waitForFunction(() => document.querySelector('[data-testid="limit"]')?.value?.length > 0)
  await shot('new')
  await page.getByTestId('create').click()
  await page.waitForURL(/#\/round\/\d+$/)
  await page.getByTestId('buy-panel').waitFor()
  check('A new round opens and its page shows', true)
  check('The new round carries its wallet limit', (await page.getByTestId('wallet-limit').innerText()).includes('at most 1 ticket'))
  check('The new round shows the fewest wallets it needs', (await page.getByTestId('wallet-floor').innerText()).includes('at least 2 wallets (0 so far)'))
  check('The new round names the relayer as its runner', (await page.getByTestId('runner-line').innerText()).includes('runner'))
  check(
    'The new round is for the two wallets named and the one private invitation',
    (await page.getByTestId('invitations-line').innerText()).includes('By invitation only: 1 private invitation and 2 wallets named by address'),
  )
  check(
    'The new round pays its shares in two parts an hour apart',
    (await page.getByTestId('parts-line').innerText()).includes('Shares are paid in 2 equal parts, one every 1 hour'),
  )
  check('The new round says its claims open an hour after the buy', (await page.getByTestId('claim-delay-line').innerText()).includes('Claims open 1 hour after the buy'))
  check('Its opener, who is on the list, is told so', (await page.getByTestId('invited-status').innerText()).includes('is invited'))
  // The opener pastes one more code while tickets are sold, and the person whose code was on the form takes a ticket.
  await page.getByTestId('invite-panel').waitFor()
  await page.getByTestId('invite-codes').fill('nonsense')
  check(
    'The opener cannot add something that is not a code',
    (await page.getByTestId('invite-codes-send').isDisabled()) && (await page.getByTestId('invite-codes-bad').innerText()).includes('nonsense'),
  )
  await page.getByTestId('invite-codes').fill(code1)
  await page.getByTestId('invite-codes-send').click()
  await toast('1 private invitation given')
  await page.waitForFunction(() => document.querySelector('[data-testid="invitations-line"]')?.textContent?.includes('2 private invitations'))
  check('The opener gives out one more private invitation', true)
  const opened = page.url().match(/round\/(\d+)$/)[1]
  await useDemo(0)
  await go(`/round/${opened}`)
  await page.getByTestId('invitation-check').click()
  await page.getByTestId('invitation-result').waitFor()
  check('The person whose code the opener pasted finds the invitation', (await page.getByTestId('invitation-result').innerText()).includes("is on this round's list"))
  await page.getByTestId('buy').click()
  await toast('You hold 1 more ticket')
  check('And takes a ticket from a wallet that is on no list', true)

  // ---- a sealed launch: one form and one press that sends its three transactions, the token, its round, and the round named
  await useDemo(1)
  await go('/launch')
  await page.getByTestId('launch-go').waitFor()
  {
    const stateOf = (n) => page.getByTestId(`launch-step-${n}`).getAttribute('data-state')
    const states = async () => `${await stateOf(1)} ${await stateOf(2)} ${await stateOf(3)}`
    check(
      'The launch is one form with one button, and its three transactions wait',
      (await page.getByTestId('launch-form').count()) === 1 &&
        (await page.getByTestId('launch-go').innerText()) === 'Launch' &&
        (await page.getByTestId('round-form').count()) === 0 &&
        (await page.getByTestId('create').count()) === 0 &&
        (await states()) === 'wait wait wait',
      await states(),
    )
    check(
      "The connected wallet is not the signer OpenFour's Core takes creations from, and the page says who signs here",
      privateKeyToAccount(local.sealed.signerKey).address !== demo[1] &&
        (await page.getByTestId('launch-signer-only').count()) === 0 &&
        (await page.getByTestId('launch-signed-by').innerText()).includes("the relayer signs the creation in OpenFour's place"),
    )
    check(
      'Before the press the page says that three transactions are sent, and that a stopped launch can be continued',
      /Launch sends three transactions, one after the other.*the launch continues from where it stopped/s.test(await page.getByTestId('launch-asks').innerText()),
      await page.getByTestId('launch-asks').innerText(),
    )
    {
      const words = await page.getByTestId('launch-terms').innerText()
      check(
        "The opening round's terms are said in sentences, and they meet the rules for an opening round as they stand",
        [
          'A ticket costs 0.002',
          'sold for 15 minutes',
          'Any wallet can take tickets, at most 3 tickets per wallet, 100 tickets in all',
          'at least 10 different wallets take 30 tickets or more',
          'released in 2 parts, 1 hour apart',
          'claims open 1 hour after the buy',
        ].every((t) => words.includes(t)),
        words,
      )
    }
    check(
      'It cannot be launched without a name, and says why',
      (await page.getByTestId('launch-go').isDisabled()) && (await page.getByTestId('launch-why').innerText()) === 'Enter the token name.',
    )
    await page.getByTestId('launch-name').fill('Reef')
    await page.getByTestId('launch-symbol').fill('REEF')
    await page.waitForFunction(() => !document.querySelector('[data-testid="launch-go"]')?.disabled)
    check('With a name and a symbol it can be launched as it stands, the round’s terms still folded away', !(await page.getByTestId('size').isVisible()))
    // The round's terms, behind one fold: the same fields the round's own form has, without the token.
    await page.getByTestId('launch-change-terms').click()
    check(
      "The fold holds the round's terms, starting from ones that meet the rules for an opening round",
      (await page.getByTestId('token-choice').count()) === 0 &&
        (await page.getByTestId('size').inputValue()) === '0.002' &&
        (await page.getByTestId('opening-rules').innerText()).includes('at least 10 different wallets') &&
        (await page.getByTestId('who-any').getAttribute('class')) === 'on' &&
        !(await page
          .getByTestId('invited')
          .isVisible()
          .catch(() => false)) &&
        (await page.getByTestId('per-wallet').inputValue()) === '3' &&
        (await page.getByTestId('min-wallets').inputValue()) === '10' &&
        (await page.getByTestId('claim-delay').isVisible()) &&
        (await page.getByTestId('parts-2').getAttribute('class')) === 'on',
    )
    // Each rule is said before the first transaction, while there is no token yet.
    const why = async (text) => {
      await page.waitForFunction((t) => document.querySelector('[data-testid="launch-why"]')?.textContent?.includes(t), text)
      return page.getByTestId('launch-go').isDisabled()
    }
    await page.getByTestId('min-wallets').fill('9')
    check('Fewer than ten wallets is refused before anything is sent', await why('at least 10 different wallets'))
    await page.getByTestId('min-wallets').fill('10')
    await page.getByTestId('parts-1').click()
    check('Shares paid at once are refused before anything is sent', await why('at least 2 parts'))
    await page.getByTestId('parts-2').click()
    await page.getByTestId('advanced').click()
    await page.getByTestId('min').fill('29')
    check('A wallet with more than a tenth is refused before anything is sent', await why('must be 30 or more'))
    await page.getByTestId('per-wallet').fill('4')
    await page.waitForFunction(() => document.querySelector('[data-testid="min"]')?.value === '40')
    await page.getByTestId('per-wallet').fill('3')
    await page.getByTestId('min').fill('30')
    check(
      'The price limit is left for when the token exists, and the page says how it is set',
      (await page.getByTestId('limit').inputValue()) === '' && (await page.getByTestId('limit-later').innerText()).includes("10% under OpenFour's price"),
      await page.getByTestId('limit-later').innerText(),
    )
    await page.getByTestId('limit').fill('nothing')
    check('A price limit typed by hand must be a number', await why('The price limit must be a number above zero'))
    await page.getByTestId('limit').fill('')
    await page.getByTestId('advanced').click()
    await page.getByTestId('who-listed').click()
    check('With invited wallets only, the list is required and must hold ten', await why('at least 10, the fewest wallets the round needs'))
    await page.getByTestId('who-any').click()
    // The sale and the hour for the buy must fit inside the sealed time that was picked.
    const day = page.getByTestId('sale').getByRole('button', { name: '1 day' })
    const sealedFor = (text) => page.getByTestId('launch-sealed-for').getByRole('button', { name: text, exact: true }).click()
    const dayShut = await day.isDisabled()
    await sealedFor('3 days')
    const dayOpen = !(await day.isDisabled())
    await day.click()
    await sealedFor('1 day')
    check(
      'A sale that would not close and buy within the sealed time cannot be picked, and one picked for a longer seal is refused for a shorter',
      dayShut && dayOpen && (await why('before the token stops being sealed')),
    )
    await page.getByTestId('sale').getByRole('button', { name: '2 min' }).click()
    await page.getByTestId('claim-delay-0').click()
    await page.waitForFunction(() => !document.querySelector('[data-testid="launch-go"]')?.disabled)
    {
      const words = await page.getByTestId('launch-terms').innerText()
      check('The sentences follow the terms as they are changed', words.includes('sold for 2 minutes') && words.includes('claims open right after the buy'), words)
    }
    await shot('launch-start')
    await page.getByTestId('launch-go').click()
    // While it runs, the same card says which transaction is being sent.
    await page.waitForFunction(() => ['now', 'done'].includes(document.querySelector('[data-testid="launch-step-1"]')?.getAttribute('data-state')))
    check('Once pressed, the list on the card shows the transaction being sent', true)
    await page.waitForURL(/#\/launch\/0x[0-9a-fA-F]{40}$/, { timeout: 180_000 })
    const token = page.url().match(/launch\/(0x[0-9a-fA-F]{40})$/)[1]
    await page.getByTestId('launch-named-line').waitFor({ timeout: 120_000 })
    const roundId = (await page.getByTestId('launch-named-line').innerText()).match(/Round (\d+)/)[1]
    check(
      'One press of Launch creates the token, opens its round and names it as the opening round, with three transactions linked',
      (await states()) === 'done done done' &&
        (await page.getByTestId('launch-tx-1').count()) === 1 &&
        (await page.getByTestId('launch-tx-2').count()) === 1 &&
        (await page.getByTestId('launch-tx-3').count()) === 1 &&
        (await page.getByTestId('launch-token-line').innerText()).includes('REEF') &&
        (await page.getByTestId('launch-round-line').innerText()).includes(`Round ${roundId}`),
      await states(),
    )
    check(
      'Nothing is left to press but the link to the round',
      (await page.getByTestId('launch-resume').count()) === 0 &&
        (await page.getByTestId('round-form').count()) === 0 &&
        (await page.getByTestId('launch-open-round').getAttribute('href')) === `#/round/${roundId}`,
    )
    check(
      'The token address is shown in full, with a button that copies it',
      (await page.getByTestId('launch-token-address').locator('code').innerText()) === token &&
        (await page.getByTestId('launch-token-address').getByRole('button', { name: 'Copy address' }).count()) === 1,
    )
    check(
      'The guide says what the round needs to buy',
      (await page.getByTestId('launch-needs').innerText()).includes('at least 10 different wallets take 30 tickets or more'),
      await page.getByTestId('launch-needs').innerText(),
    )
    check(
      'The terms kept for the launch are dropped once it is named; its transactions stay',
      await page.evaluate(() => {
        const keys = Object.keys(localStorage)
        return !keys.some((k) => k.startsWith('shoal.launch-terms.')) && keys.some((k) => k.startsWith('shoal.launch.'))
      }),
    )
    await shot('launch-done')
    // Loaded again, the page is where it was: the launch is read from the chain.
    await page.reload()
    await page.waitForLoadState('domcontentloaded')
    await page.getByTestId('launch-named-line').waitFor()
    check(
      'Loaded again, the launch is shown as finished with its three transactions',
      (await states()) === 'done done done' && (await page.locator('[data-testid^="launch-tx-"]').count()) === 3,
    )
    await useDemo(1)

    check('With the round named, the token still cannot be bought directly', !(await directBuy(token)))
    // Another wallet sees the launch and is offered nothing to press.
    await useDemo(0)
    await go(`/launch/${token}`)
    await page.getByTestId('launch-named-line').waitFor()
    check('Any wallet can read the launch from its link', (await stateOf(3)) === 'done')
    // The round fills, closes and buys; from then on the token trades.
    await useDemo(1)
    await go(`/round/${roundId}`)
    await page.getByTestId('buy-panel').waitFor()
    check('The round says it is the opening round of the token', (await page.getByTestId('sealed-launch').innerText()).includes('This is the opening round of REEF'))
    await page.getByRole('button', { name: 'One ticket more' }).click()
    await page.getByTestId('buy').click()
    await toast('You hold 2 more tickets')
    await useDemo(2)
    await go('/')
    await go(`/round/${roundId}`)
    await page.getByTestId('buy-panel').waitFor()
    await page.getByTestId('quote').waitFor()
    check('The opening round is shown the price its own buy would get', (await page.getByTestId('quote').innerText()).includes('each ticket would get about'))
    await page.getByTestId('buy').click()
    await toast('You hold 1 more ticket')
    // Two wallets hold three tickets: the round needs ten wallets and thirty tickets. Nine more wallets take three each.
    for (let i = 0; i < 9; i++) await takeTickets(roundId, 3)
    await page.waitForFunction(() => document.querySelector('[data-testid="tickets-sold"]')?.textContent === '30')
    // The line is read from the chain a moment after the count of tickets.
    await page
      .waitForFunction(() => /11 wallets so far.*took 2 of 30/.test(document.querySelector('[data-testid="opening-holders"]')?.textContent ?? ''), null, { timeout: 20_000 })
      .catch(() => undefined)
    check(
      'The opening round says who paid for its tickets, and how many the opener took',
      /11 wallets so far, at most 3 tickets each; the opener's own wallet took 2 of 30/.test(await page.getByTestId('opening-holders').innerText()),
      await page.getByTestId('opening-holders').innerText(),
    )
    await shot('launch-round-filled')
    await rpc('evm_increaseTime', [130])
    await rpc('evm_mine')
    await page.reload()
    await page.waitForLoadState('domcontentloaded')
    await useDemo(2)
    check('Until the round buys, nobody else can', !(await directBuy(token)))
    await page.getByTestId('run-panel').waitFor()
    await page.getByTestId('run').click()
    await toast('The buy is made')
    await page.getByTestId('spend-panel').waitFor()
    check('The opening round makes the first buy of the token', (await page.getByTestId('share').innerText()).includes('REEF'))
    check('After it, the token can be bought by anyone', await directBuy(token))
    check('A finished round links the backer pass and the disclosure', (await page.getByTestId('also-pass').getAttribute('href')) === `#/pass/${roundId}`)
    // ---- a launch that stops part-way. A browser of its own, with a wallet that asks before it sends and can say no.
    {
      const main = page
      const own = privateKeyToAccount(generatePrivateKey()).address
      await rpc('anvil_setBalance', [own, '0xde0b6b3a7640000'])
      await rpc('anvil_impersonateAccount', [own])
      const second = await browser.newContext({ viewport: { width: 1440, height: 900 } })
      // The wallet: every request goes to the node, which sends for this account without a key. A count kept in
      // storage, so that it outlives a reload, makes it decline the transaction that many requests from now.
      await second.addInitScript(
        ({ own, node }) => {
          let n = 0
          const ask = async (method, params) => {
            const r = await fetch(node, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method, params }) })
            const answer = await r.json()
            if (answer.error) throw Object.assign(new Error(answer.error.message), { code: answer.error.code, data: answer.error.data })
            return answer.result
          }
          window.ethereum = {
            request: async ({ method, params }) => {
              if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [own]
              if (method === 'wallet_switchEthereumChain' || method === 'wallet_addEthereumChain') return null
              if (method === 'eth_sendTransaction') {
                const left = Number(localStorage.getItem('test.declineAt') ?? '0')
                if (left > 0) localStorage.setItem('test.declineAt', String(left - 1))
                if (left === 1) throw Object.assign(new Error('User rejected the request.'), { code: 4001 })
              }
              return ask(method, params ?? [])
            },
            on: () => undefined,
            removeListener: () => undefined,
          }
        },
        { own, node: RPC },
      )
      page = watch(await second.newPage())
      const useOwn = async () => {
        await page.getByTestId('connect').click()
        await page.getByRole('button', { name: /Browser wallet/ }).click()
        await page.getByTestId('account').waitFor()
      }
      const declineAt = (n) => page.evaluate((n) => localStorage.setItem('test.declineAt', String(n)), n)
      const again = async () => {
        await page.reload()
        await page.waitForLoadState('domcontentloaded')
        await useOwn()
      }
      const start = async (name, symbol) => {
        await go('/launch')
        await page.getByTestId('launch-go').waitFor()
        await page.getByTestId('launch-name').fill(name)
        await page.getByTestId('launch-symbol').fill(symbol)
        await page.getByTestId('launch-change-terms').click()
        await page.getByTestId('sale').getByRole('button', { name: '2 min' }).click()
        await page.waitForFunction(() => !document.querySelector('[data-testid="launch-go"]')?.disabled)
      }
      await go('/launch')
      await useOwn()
      await start('Wrack', 'WRACK')
      check(
        "With a wallet of the visitor's own the page says how often it will ask",
        (await page.getByTestId('launch-asks').innerText()).includes('your wallet asks you to confirm three times'),
        await page.getByTestId('launch-asks').innerText(),
      )
      // The wallet confirms the token and declines the round.
      await declineAt(2)
      await page.getByTestId('launch-go').click()
      await page.waitForURL(/#\/launch\/0x[0-9a-fA-F]{40}$/, { timeout: 180_000 })
      const stopped = page.url().match(/launch\/(0x[0-9a-fA-F]{40})$/)[1]
      await page.getByTestId('launch-resume').waitFor({ timeout: 120_000 })
      await toast('You declined the request in your wallet. WRACK is created: press Continue')
      check(
        'A declined second signature loses nothing: the token is created, and one button, Continue, takes up what is left',
        (await states()) === 'done now wait' &&
          (await page.getByTestId('launch-tx-1').count()) === 1 &&
          (await page.getByTestId('launch-tx-2').count()) === 0 &&
          (await page.getByTestId('launch-resume').count()) === 1 &&
          (await page.getByTestId('launch-resume').innerText()) === 'Continue' &&
          !(await page.getByTestId('create').isVisible()) &&
          (await page.getByTestId('launch-token-line').innerText()).includes('WRACK'),
        await states(),
      )
      check(
        'The terms chosen before the token existed came along, and the page says what Continue will do',
        (await page.getByTestId('launch-terms').innerText()).includes('sold for 2 minutes') &&
          /Continue opens it with the terms you chose and names it.*your wallet asks twice/s.test(await page.getByTestId('launch-left').innerText()),
        await page.getByTestId('launch-left').innerText(),
      )
      check('The token of the stopped launch cannot be bought directly', !(await directBuy(stopped)))
      await shot('launch-stopped')
      // Loaded again, the terms are still there. Continue opens the round; this time the wallet declines the naming.
      await again()
      await page.getByTestId('launch-resume').waitFor()
      check('Loaded again, the chosen terms and Continue are still there', (await page.getByTestId('launch-terms').innerText()).includes('sold for 2 minutes'))
      await declineAt(2)
      await page.getByTestId('launch-resume').click()
      await page.getByTestId('launch-round-line').waitFor({ timeout: 120_000 })
      await page.waitForFunction(() => document.querySelector('[data-testid="launch-resume"]') && !document.querySelector('[data-testid="launch-resume"]').disabled)
      const stoppedRound = (await page.getByTestId('launch-round-line').innerText()).match(/Round (\d+)/)[1]
      check(
        'Continue opens the round with those terms; with the naming declined the round stays open and Continue is still the one button',
        (await states()) === 'done done now' &&
          (await page.getByTestId('launch-tx-2').count()) === 1 &&
          (await page.getByTestId('launch-tx-3').count()) === 0 &&
          (await page.getByTestId('launch-resume').count()) === 1 &&
          (await page.getByTestId('round-form').count()) === 0,
        await states(),
      )
      await again()
      await page.getByTestId('launch-resume').waitFor()
      check(
        'Loaded again, the launch resumes at the naming with the transactions of the first two',
        (await states()) === 'done done now' && (await page.getByTestId('launch-tx-1').count()) === 1 && (await page.getByTestId('launch-tx-2').count()) === 1,
      )
      await shot('launch-name')
      await page.getByTestId('launch-resume').click()
      await page.getByTestId('launch-named-line').waitFor({ timeout: 120_000 })
      check(
        'Continue names the round: the launch that was declined twice is finished, with its three transactions',
        (await states()) === 'done done done' &&
          (await page.locator('[data-testid^="launch-tx-"]').count()) === 3 &&
          (await page.getByTestId('launch-named-line').innerText()).includes(`Round ${stoppedRound}`) &&
          (await page.getByTestId('launch-resume').count()) === 0 &&
          (await page.getByTestId('launch-needs').innerText()).includes('at least 10 different wallets take 30 tickets or more'),
        await states(),
      )

      // A launch that stopped and is taken up in a browser that does not hold its terms: the round's form is
      // shown, and its one button opens the round and names it.
      await start('Kombu', 'KOMBU')
      await declineAt(2)
      await page.getByTestId('launch-go').click()
      await page.waitForURL(/#\/launch\/0x[0-9a-fA-F]{40}$/, { timeout: 180_000 })
      const elsewhere = page.url().match(/launch\/(0x[0-9a-fA-F]{40})$/)[1]
      await page.getByTestId('launch-resume').waitFor({ timeout: 120_000 })
      await page.evaluate(() => {
        for (const k of Object.keys(localStorage)) if (k.startsWith('shoal.launch-terms.')) localStorage.removeItem(k)
      })
      await again()
      await page.getByTestId('round-form').waitFor()
      check(
        'Without the chosen terms the form for the round is shown, and its one button opens the round and names it',
        (await states()) === 'done now wait' &&
          (await page.getByTestId('launch-resume').count()) === 0 &&
          (await page.getByTestId('launch-terms').count()) === 0 &&
          (await page.getByTestId('create').innerText()) === 'Open the round and name it' &&
          (await page.getByTestId('launch-left').innerText()).includes('your wallet asks twice'),
        await page.getByTestId('launch-left').innerText(),
      )
      // A round of the opener's for this token that a few wallets could fill: the guide says it cannot be the
      // opening round, its own page offers no button to name it, and the token's module refuses it.
      {
        await go('/new')
        await page.getByTestId('token-other').click()
        await page.getByTestId('token').fill(elsewhere)
        await page.getByTestId('token-sealed').waitFor()
        await page.getByTestId('sale').getByRole('button', { name: '2 min' }).click()
        await page.waitForFunction(() => !document.querySelector('[data-testid="create"]')?.disabled)
        await page.getByTestId('create').click()
        await page.waitForURL(/#\/round\/\d+$/)
        const small = page.url().match(/round\/(\d+)$/)[1]
        await page.getByTestId('opening-unfit').waitFor()
        check(
          'A round that a few wallets could fill is told it cannot be the opening round, and is offered no button',
          (await page.getByTestId('opening-unfit').innerText()).includes('must need at least 10 different wallets') && (await page.getByTestId('name-opening-round').count()) === 0,
        )
        await go(`/launch/${elsewhere}`)
        await page.getByTestId('launch-unfit').waitFor()
        check(
          'The guide says so too, and still offers the form for a round that can',
          (await page.getByTestId('launch-unfit').innerText()).includes(`Your round ${small} cannot be the opening round`) && (await page.getByTestId('round-form').count()) === 1,
        )
      }
      check(
        "The round's form is for this token and starts from terms that meet the rules for an opening round",
        (await page.getByTestId('token-choice').count()) === 0 &&
          (await page.getByTestId('opening-rules').innerText()).includes('at least 10 different wallets') &&
          (await page.getByTestId('who-any').getAttribute('class')) === 'on' &&
          !(await page
            .getByTestId('invited')
            .isVisible()
            .catch(() => false)) &&
          (await page.getByTestId('per-wallet').inputValue()) === '3' &&
          (await page.getByTestId('min-wallets').inputValue()) === '10' &&
          (await page.getByTestId('claim-delay').isVisible()) &&
          (await page.getByTestId('parts-2').getAttribute('class')) === 'on',
      )
      await page.getByTestId('sale').getByRole('button', { name: '2 min' }).click()
      await page.getByTestId('claim-delay-0').click()
      await page.waitForFunction(() => !document.querySelector('[data-testid="create"]')?.disabled)
      check(
        'The terms read back say who can take tickets, and they match the button',
        /Any wallet, up to 3 each; at least 10 wallets/.test(await page.getByTestId('summary').innerText()),
        await page.getByTestId('summary').innerText(),
      )
      // Each rule is said before the round is opened.
      const whyNot = async (text) => {
        await page.waitForFunction((t) => document.querySelector('[data-testid="create-why"]')?.textContent?.includes(t), text)
        return page.getByTestId('create').isDisabled()
      }
      await page.getByTestId('min-wallets').fill('9')
      check('Fewer than ten wallets is refused in the form', await whyNot('at least 10 different wallets'))
      await page.getByTestId('min-wallets').fill('10')
      await page.getByTestId('parts-1').click()
      check('Shares paid at once are refused in the form', await whyNot('at least 2 parts'))
      await page.getByTestId('parts-2').click()
      await page.getByTestId('advanced').click()
      await page.getByTestId('min').fill('29')
      check('A wallet with more than a tenth is refused in the form', await whyNot('must be 30 or more'))
      await page.getByTestId('per-wallet').fill('4')
      await page.waitForFunction(() => document.querySelector('[data-testid="min"]')?.value === '40')
      await page.getByTestId('per-wallet').fill('3')
      await page.getByTestId('min').fill('30')
      await page.getByTestId('advanced').click()
      check('The fewest tickets follow the limit per wallet', true)
      await page.getByTestId('who-listed').click()
      check('With invited wallets only, the list is required and must hold ten', await whyNot('at least 10, the fewest wallets the round needs'))
      await page.getByTestId('who-any').click()
      await page.waitForFunction(() => !document.querySelector('[data-testid="create"]')?.disabled)
      check('A sealed token still gets a price for its opening round', true)
      await shot('launch-round')
      await page.getByTestId('create').click()
      await page.getByTestId('launch-named-line').waitFor({ timeout: 120_000 })
      // The page goes from the form's own list of steps to the launch as the chain has it; the links are read once it has settled.
      const linked = async () =>
        [await page.getByTestId('launch-tx-2').count(), await page.getByTestId('launch-tx-3').count(), await page.getByTestId('launch-resume').count()].join(' ')
      for (let i = 0; i < 40 && (await linked()) !== '1 1 0'; i++) await page.waitForTimeout(500)
      check(
        'One press of the form opens the round and names it: two transactions, both linked',
        (await states()) === 'done done done' && (await linked()) === '1 1 0',
        `${await states()}; links to the round's and the naming's transactions, and offers to resume: ${await linked()}`,
      )
      await second.close()
      page = main
    }
    // A token that is not a sealed launch, and a network's own words where nothing was started.
    await go(`/launch/${local.tokens[0].address}`)
    await page.getByTestId('launch-not-sealed').waitFor()
    check('A token that was not launched sealed is said not to be', true)
  }

  // ---- the whole story on one button
  await go('/demo')
  {
    const fold = page.getByTestId('demo-fee-fold')
    await fold.waitFor()
    check(
      "The arithmetic of the relayer's fee is folded away under the button, closed until asked for",
      (await fold.locator('summary').innerText()) === 'What the relayer charges in this demo' &&
        !(await fold.evaluate((d) => d.open)) &&
        !(await page.getByTestId('demo-fee').isVisible()),
    )
    await fold.locator('summary').click()
  }
  check(
    'Before it is run the demo says what the relayer keeps of a claim',
    /Its own fee is 1% of the claim.*about \d+(\.\d)?% of each claim in all/s.test(await page.getByTestId('demo-fee').innerText()),
    await page.getByTestId('demo-fee').innerText(),
  )
  await page.getByTestId('demo-run').click()
  {
    // While the run only waits for the sale to close, the seconds left are counted down and a bar shows how far the run is.
    await page.getByTestId('demo-countdown').waitFor({ timeout: 120_000 })
    const seconds = async () => Number((await page.getByTestId('demo-countdown').innerText()).match(/^(\d+)\s+seconds? until the sale closes$/)?.[1] ?? NaN)
    const bar = async () => Number(await page.getByTestId('demo-progress').getAttribute('aria-valuenow'))
    const [first, barFirst] = [await seconds(), await bar()]
    await page.waitForTimeout(3_200)
    const [later, barLater] = (await page.getByTestId('demo-countdown').count()) ? [await seconds(), await bar()] : [0, 100]
    check(
      'While the demo waits for the close it counts the seconds down, and its bar moves on',
      first > later && barLater > barFirst && barFirst > 0,
      `${first} s then ${later} s; ${barFirst}% then ${barLater}%`,
    )
  }
  await page.getByTestId('demo-result').waitFor({ timeout: 300_000 })
  const states = await page.locator('[data-testid^="demo-step-"]').evaluateAll((els) => els.map((e) => e.getAttribute('data-state')))
  check(
    'The live demo finishes every step',
    states.every((s) => s === 'done'),
    states.join(','),
  )
  check(
    'It states the fee of its own claims, in tokens and in percent',
    /The relayer keeps [\d.,]+ \w+ of each claim, \d+(\.\d)?% of it: 1% as its fee/.test(await page.getByTestId('demo-fee').innerText()),
    await page.getByTestId('demo-fee').innerText(),
  )
  check('It ends with five receiving addresses', (await page.getByTestId('demo-result').locator('ul').nth(1).locator('li').count()) === 5)
  await shot('demo')

  // ---- a round that pays its shares in parts: what is open is claimed, each part to a wallet of its own
  await useDemo(0)
  await go('/round/8')
  await page.getByTestId('spend-panel').waitFor()
  await page.getByTestId('ticket-status').waitFor()
  await page.getByTestId('terms').locator('summary').click()
  check(
    'The round says its shares come in three parts an hour apart',
    (await page.getByTestId('parts-line').innerText()).includes('Shares are paid in 3 equal parts, one every 1 hour'),
  )
  check(
    'The claim panel lists the parts with their times: the first open, the others to come',
    (await page.getByTestId('parts-table').locator('tbody tr').count()) === 3 &&
      /1 of 3\s+since/.test(await page.getByTestId('part-0').innerText()) &&
      /2 of 3\s+in \d+m/.test(await page.getByTestId('part-1').innerText()) &&
      /3 of 3\s+in 1h/.test(await page.getByTestId('part-2').innerText()),
    (await page.getByTestId('parts-table').innerText()).replace(/\s+/g, ' '),
  )
  check(
    'A wallet with two tickets has two parts to claim now and four later',
    /2 tickets here, 3 parts each; 2 parts can be claimed now, 4 later/.test(await page.getByTestId('ticket-status').innerText()),
    await page.getByTestId('ticket-status').innerText(),
  )
  check(
    'A round paid in parts offers every part at once first, and one claim at a time folded under it',
    (await page.getByTestId('claim-all-make').innerText()) === 'Claim every part, each to a new address' && !(await page.getByTestId('dest-separate').isVisible()),
  )
  await byPart()
  check('A wallet of its own for each claim is what the page offers first', (await page.getByTestId('dest-separate').getAttribute('class')).includes('on'))
  await page.getByTestId('make-separate').click()
  const apart = await page.getByTestId('separate-list').locator('b').allInnerTexts()
  check('Two new wallets are made, one for each claim', apart.length === 2 && apart.every((a) => /^0x[0-9a-fA-F]{40}$/.test(a.trim())) && apart[0] !== apart[1])
  check('Claiming waits until their keys are saved', await page.getByTestId('spend').isDisabled())
  {
    const [file] = await Promise.all([page.waitForEvent('download'), page.getByTestId('download-separate').click()])
    check('Their keys can be saved as one file', /shoal-wallets-round-8\.json/.test(file.suggestedFilename()))
  }
  await page.getByTestId('saved').check()
  await page.waitForFunction(() => /%/.test(document.querySelector('[data-testid="fee-share"]')?.textContent ?? ''))
  check('The fee is stated against the part', /HALO, 1%$/.test(await page.getByTestId('fee-share').innerText()), await page.getByTestId('fee-share').innerText())
  check('Two claims sent now are said to land together', (await page.getByTestId('burst-hint').count()) === 1)
  await shot('round-parts')
  await page.getByTestId('spend').click()
  await toast('2 parts claimed')
  await page.waitForFunction(() => /2 of 2 claimed/.test(document.querySelector('[data-testid="part-0-mine"]')?.textContent ?? ''))
  check('Both open parts are claimed, each to its own new wallet', (await coinOf(apart[0].trim())) > 0n && (await coinOf(apart[1].trim())) > 0n)
  await page.getByTestId('next-part').waitFor()
  check(
    'The page says when the next part opens, and that the rest loses nothing by waiting',
    /The next part opens in \d+m/.test(await page.getByTestId('next-part').innerText()) && /0 of 2 claimed/.test(await page.getByTestId('part-1-mine').innerText()),
    await page.getByTestId('next-part').innerText(),
  )
  check('Nothing can be claimed until then', (await page.getByTestId('ticket-status').innerText()).includes('0 parts can be claimed now, 4 later'))

  // ---- a round that keeps its shares back for an hour after its buy
  await useDemo(0)
  await go('/round/7')
  await page.getByTestId('spend-panel').waitFor()
  await page.getByTestId('claims-closed').waitFor()
  check(
    'A round whose claims are not open says when they open',
    /Claims open in \d+m \d+s/.test(await page.getByTestId('claims-closed').innerText()),
    await page.getByTestId('claims-closed').innerText(),
  )
  check('The round page carries the same line', (await page.getByTestId('claim-delay-line').innerText()).includes('Claims open in'))
  await page.getByTestId('dest-paste').click()
  await page.getByTestId('paste-address').fill('0x00000000000000000000000000000000000000bb')
  await page.getByTestId('via-direct').click()
  check(
    'The claim cannot be pressed before the time, and the button counts down',
    (await page.getByTestId('spend').isDisabled()) && (await page.getByTestId('spend').innerText()).includes('Claims open in'),
  )
  {
    const first = await page.getByTestId('spend').innerText()
    await page.waitForFunction((t) => document.querySelector('[data-testid="spend"]')?.textContent !== t, first, { timeout: 10_000 })
    check('The countdown moves', true)
  }
  await shot('round-claims-closed')
  // An hour passes on the local chain. The page is loaded again so that its clock follows.
  await rpc('evm_increaseTime', [3600])
  await rpc('evm_mine')
  await page.reload()
  await page.waitForLoadState('domcontentloaded')
  await useDemo(0)
  await go('/')
  await go('/round/7')
  await page.getByTestId('spend-panel').waitFor()
  await page.getByTestId('ticket-status').waitFor()
  check('Once the time has passed the note is gone', (await page.getByTestId('claims-closed').count()) === 0)
  check('The round page says claims opened', (await page.getByTestId('claim-delay-line').innerText()).includes('Claims opened'))
  await page.getByTestId('dest-paste').click()
  await page.getByTestId('paste-address').fill('0x00000000000000000000000000000000000000bb')
  await page.getByTestId('via-direct').click()
  await page.getByRole('button', { name: 'One claim fewer' }).click()
  await page.getByTestId('spend').click()
  await toast('1 ticket claimed')
  check('After the hour the claim goes through', true)
  // And one more through the relayer.
  await page.waitForFunction(() => /1 still/.test(document.querySelector('[data-testid="ticket-status"]')?.textContent ?? ''))
  await page.getByTestId('via-relayer').click()
  await page.getByTestId('spend').click()
  await toast('1 ticket claimed')
  await page.waitForFunction(() => /0 still/.test(document.querySelector('[data-testid="ticket-status"]')?.textContent ?? ''))
  check('And so does a claim sent by the relayer', true)
  // The same hour opened the second part of the round that pays in parts.
  await go('/round/8')
  await page.getByTestId('ticket-status').waitFor()
  check(
    'An hour later the second part can be claimed, and the third still waits',
    /2 parts can be claimed now, 2 later/.test(await page.getByTestId('ticket-status').innerText()) && /2 of 3\s+since/.test(await page.getByTestId('part-1').innerText()),
    await page.getByTestId('ticket-status').innerText(),
  )
  await byPart()
  await page.getByTestId('dest-paste').click()
  await page.getByTestId('paste-address').fill('0x00000000000000000000000000000000000000cc')
  await page.getByTestId('via-direct').click()
  check('Two claims to one address are said to show they belong together', (await page.getByTestId('together-hint').innerText()).includes('can be seen to belong together'))
  await page.getByTestId('spend').click()
  await toast('2 parts claimed')
  await page.waitForFunction(() => /2 of 2 claimed/.test(document.querySelector('[data-testid="part-1-mine"]')?.textContent ?? ''))
  check('The second part is claimed, to one address this time', true)

  // ---- every part on one button: a new address for each, all handed to the relayer, the part that is not open held until it is
  await useDemo(2)
  await go('/round/8')
  await page.getByTestId('ticket-status').waitFor()
  await page.getByTestId('claim-all-make').waitFor()
  check(
    'The third wallet has one ticket with all three parts to claim',
    /2 parts can be claimed now, 1 later/.test(await page.getByTestId('ticket-status').innerText()),
    await page.getByTestId('ticket-status').innerText(),
  )
  await page.getByTestId('claim-all-within').selectOption('120')
  await page.getByTestId('claim-all-make').click()
  const each = (await page.getByTestId('claim-all-list').locator('b').allInnerTexts()).map((a) => a.trim())
  check(
    'Three new addresses are shown before anything is sent, one for each part',
    each.length === 3 && new Set(each).size === 3 && each.every((a) => /^0x[0-9a-fA-F]{40}$/.test(a)),
    each.join(' '),
  )
  check('Nothing can be sent until their keys are saved', await page.getByTestId('claim-all-send').isDisabled())
  check(
    'And nothing was sent: no address holds anything yet',
    (await Promise.all(each.map(coinOf))).every((c) => c === 0n),
  )
  {
    const [file] = await Promise.all([page.waitForEvent('download'), page.getByTestId('claim-all-download').click()])
    const kept = JSON.parse(readFileSync(await file.path(), 'utf8'))
    check(
      'The keys of all three are saved as one file',
      kept.length === 3 && kept.every((k, i) => k.part === i + 1 && k.address === each[i] && privateKeyToAccount(k.privateKey).address === each[i]),
    )
  }
  await page.getByTestId('claim-all-saved').check()
  await shot('round-claim-all')
  await page.getByTestId('claim-all-send').click()
  await toast('The relayer holds 3 claims')
  check('All three are handed to the relayer in one go', (await page.getByTestId('waiting').locator('li').count()) + (await page.getByTestId('done').locator('li').count()) === 3)
  check('Nothing is left to claim by hand', (await page.getByTestId('claim-all-make').count()) === 0)
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="done"] li').length === 2, null, { timeout: 240_000 })
  check('The two open parts arrive, each at its own address', (await coinOf(each[0])) > 0n && (await coinOf(each[1])) > 0n && (await coinOf(each[2])) === 0n)
  check(
    'The part that is not open yet is still held',
    (await page.getByTestId('waiting').locator('li').count()) === 1 && /Part 3: held/.test(await page.getByTestId('waiting').innerText()),
  )
  await rpc('evm_increaseTime', [3600])
  await rpc('evm_mine')
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="done"] li').length === 3, null, { timeout: 300_000 })
  check('When its hour comes the relayer sends the third, to the third address', (await coinOf(each[2])) > 0n)
  await page.waitForFunction(() => /1 of 1 claimed/.test(document.querySelector('[data-testid="part-2-mine"]')?.textContent ?? ''), null, { timeout: 60_000 })
  check('Every part of the ticket is claimed', true)
  await go('/round/8')
  await page.getByTestId('audit').click()
  await page.getByTestId('audit-result').waitFor({ timeout: 120_000 })
  check(
    'The audit of a round in parts passes, with its checks part by part',
    (await page.getByTestId('audit-result').getAttribute('class')).includes('good') &&
      (await page.getByTestId('audit-panel').innerText()).includes('No part was paid to more tickets than were sold'),
    (await page.getByTestId('audit-result').innerText()).slice(0, 120),
  )

  // ---- other pages render
  await go('/how')
  await page.getByRole('heading', { name: 'What stays private, and from whom' }).waitFor()
  check('The privacy model page renders', true)
  await go('/round/999')
  await page.getByRole('heading', { name: 'There is no round 999' }).waitFor()
  check('An unknown round says so', true)
  await go('/nowhere')
  await page.getByRole('heading', { name: 'There is no page here' }).waitFor()
  check('An unknown page says so', true)

  // ---- the menu: four links, in the top bar where there is room; the other pages are linked where they are used and in the footer
  for (const width of [1280, 900]) {
    await page.setViewportSize({ width, height: 800 })
    await go('/')
    await page.getByTestId('rounds').waitFor()
    const wide = await page.evaluate(() => ({ page: document.documentElement.scrollWidth, screen: document.documentElement.clientWidth }))
    const links = await page
      .locator('header nav a')
      .evaluateAll((els) => els.map((e) => ({ text: e.textContent, right: e.getBoundingClientRect().right, shown: e.getBoundingClientRect().width > 0 })))
    check(
      `At ${width} px the menu is Rounds, Open a round, Live demo, How it works, all on the screen`,
      links.map((l) => l.text).join(', ') === 'Rounds, Open a round, Live demo, How it works' && links.every((l) => l.shown && l.right <= wide.screen) && wide.page <= wide.screen,
      `${links.map((l) => l.text).join(', ')}; ${wide.page} px on ${wide.screen} px`,
    )
  }
  await page.setViewportSize({ width: 1280, height: 800 })
  {
    const foot = await page.locator('footer nav a').evaluateAll((els) => els.map((e) => `${e.textContent} ${e.getAttribute('href')}`))
    check(
      'The footer links the sealed launch, invitations, rosters, the backer pass and disclosure',
      foot.join(', ') === 'Sealed launch #/launch, Invitations #/invite, Rosters #/rosters, Backer pass #/pass, Disclose a ticket #/disclose',
      foot.join(', '),
    )
    await page.locator('footer nav a', { hasText: 'Invitations' }).click()
    await page.getByTestId('invitation-card').waitFor()
    await page.locator('footer nav a', { hasText: 'Rosters' }).click()
    await page.getByTestId('rosters-intro').waitFor()
    await page.locator('footer nav a', { hasText: 'Backer pass' }).click()
    await page.getByTestId('pass-make').waitFor()
    await page.locator('footer nav a', { hasText: 'Disclose a ticket' }).click()
    await page.getByTestId('disclose-round').waitFor()
    check('Each opens from the footer', true)
    await go('/round/1')
    await page.getByTestId('also').waitFor()
    await page.getByTestId('also-pass').click()
    await page.getByTestId('pass-make').waitFor()
    check('A finished round links the backer pass, with the round filled in', (await page.getByTestId('pass-round').inputValue()) === '1')
    await go('/round/1')
    await page.getByTestId('also-disclose').click()
    await page.getByTestId('disclose-round').waitFor()
    check('And the disclosure, with the round filled in', (await page.getByTestId('disclose-round').inputValue()) === '1')
    await go('/new')
    await page.getByTestId('preset-invited').click()
    check('The form for an invited round links the Invitations page', (await page.getByTestId('round-form').locator('a[href="#/invite"]').count()) === 1)
  }
  await shot('home-1280')
  for (const [route, wait, name] of [
    ['/', 'rounds', 'home'],
    ['/new', 'round-form', 'new'],
    ['/launch', 'launch-step-1', 'launch'],
    ['/round/8', 'spend-panel', 'round-8'],
    ['/how', null, 'how'],
  ]) {
    await go(route)
    if (wait) await page.getByTestId(wait).waitFor()
    await page.waitForTimeout(600)
    await shot(`wide-${name}`)
  }

  // ---- rosters: a list of members kept by one wallet, and a sealed launch of another wallet bound to it
  {
    const facts = () => page.getByTestId('roster-facts').innerText()
    await useDemo(0)
    await go('/rosters')
    await page.getByTestId('rosters-none').waitFor()
    check(
      'The Rosters page says in two sentences what a roster is, and that none is open yet',
      (await page.getByTestId('rosters-intro').innerText()).split('. ').length === 2 && (await page.getByTestId('rosters-none').innerText()) === 'No roster has been opened yet.',
      await page.getByTestId('rosters-intro').innerText(),
    )
    check('A roster cannot be opened without a name', await page.getByTestId('roster-create').isDisabled())
    await page.getByTestId('roster-name').fill('Reef divers')
    await page.getByTestId('roster-create').click()
    await page.waitForURL(/#\/roster\/1$/, { timeout: 120_000 })
    await page.getByTestId('roster-add').waitFor()
    check(
      'One field and one button open a roster; its page names it, its keeper and its size',
      (await page.getByTestId('roster-title').innerText()) === 'Roster 1: Reef divers' &&
        /Kept by 0x[0-9a-fA-F]+…[0-9a-fA-F]+ \(this wallet\)\. It has 0 members\./.test(await facts()),
      await facts(),
    )
    // The keeper pastes what people sent: the code of the second demo wallet, eleven of people who are not here, one twice and one that is no code.
    const others = Array.from({ length: 11 }, newCode)
    await page.getByTestId('roster-codes').fill([code1, ...others, others[0], 'shoal-invite-nothing'].join('\n'))
    check(
      'The box says how many codes it read and what is wrong, in words, and adds nothing until that is put right',
      /^12 codes read; 1 repeated entry left out\.$/.test(await page.getByTestId('roster-codes-count').innerText()) &&
        (await page.getByTestId('roster-codes-bad').innerText()) === 'Not an invitation code: line 14, "shoal-invite-nothing".' &&
        (await page.getByTestId('roster-add-go').isDisabled()),
      `${await page.getByTestId('roster-codes-count').innerText()} | ${await page.getByTestId('roster-codes-bad').innerText()}`,
    )
    await page.getByTestId('roster-codes').fill([code1, ...others, others[0]].join('\n'))
    check('Its button says how many members it adds', (await page.getByTestId('roster-add-go').innerText()) === 'Add 12 members')
    await page.getByTestId('roster-add-go').click()
    await toast('12 members added to roster 1')
    await page.waitForFunction(() => document.querySelector('[data-testid="roster-facts"]')?.textContent?.includes('It has 12 members'))
    check('The keeper adds twelve members with one press', true)
    await page.getByTestId('roster-check').click()
    await page.getByTestId('roster-answer').waitFor()
    check(
      'The keeper, whose own code is not on the roster, is told so and given the code to send',
      (await page.getByTestId('roster-answer').innerText()).includes('No. Your code is not on this roster. Send this code to the keeper:') &&
        (await page.getByTestId('roster-my-code').innerText()).trim() === code0,
      await page.getByTestId('roster-answer').innerText(),
    )
    check(
      "It gives the keeper's address in full and says that the code must reach the keeper outside the site",
      (await page.getByTestId('roster-keeper-address').locator('code').innerText()).trim().toLowerCase() === demo[0].toLowerCase() &&
        (await page.getByTestId('roster-no-messaging').innerText()).startsWith('Shoal has no messaging.'),
      await page.getByTestId('roster-no-messaging').innerText(),
    )
    await page.getByTestId('roster-launches-none').waitFor()
    check(
      'A roster no launch is bound to says so, above the question and the box of its keeper',
      (await page.getByTestId('roster-launches-none').innerText()).trim() === 'None yet.' &&
        (await page.evaluate(() => {
          const top = (id) => document.querySelector(`[data-testid="${id}"]`).getBoundingClientRect().top
          return top('roster-launches') < top('roster-mine') && top('roster-mine') < top('roster-add')
        })),
    )
    await shot('roster')
    // The keeper cannot bind a launch of its own to the roster it keeps.
    await go('/launch')
    await page.getByTestId('launch-go').waitFor()
    await page.getByTestId('launch-name').fill('Own')
    await page.getByTestId('launch-symbol').fill('OWN')
    await page.getByTestId('launch-change-terms').click()
    await page.getByTestId('who-roster').click()
    check(
      'With a roster chosen and no number, the launch waits for it',
      (await page.getByTestId('launch-go').isDisabled()) && (await page.getByTestId('launch-why').innerText()) === 'Enter the number of the roster.',
      await page.getByTestId('launch-why').innerText(),
    )
    await page.getByTestId('roster-id').fill('7')
    await page.getByTestId('roster-problem').waitFor()
    check(
      'A roster that does not exist is refused in words',
      (await page.getByTestId('roster-problem').innerText()) === 'There is no roster 7.' && (await page.getByTestId('launch-go').isDisabled()),
      await page.getByTestId('roster-problem').innerText(),
    )
    await page.getByTestId('roster-pick-1').click()
    await page.getByTestId('roster-line').waitFor()
    await page.waitForFunction(() => document.querySelector('[data-testid="roster-problem"]')?.textContent?.startsWith('You keep'))
    check(
      'The wallet that keeps the roster is refused before any transaction, and told why',
      (await page.getByTestId('roster-problem').innerText()) === 'You keep this roster. A launch can be bound only to a roster kept by another address.' &&
        (await page.getByTestId('launch-go').isDisabled()) &&
        (await page.getByTestId('launch-why').innerText()).startsWith('You keep this roster.'),
      await page.getByTestId('launch-why').innerText(),
    )

    // A member asks, and is told yes; then a third wallet launches a token bound to the roster.
    await useDemo(1)
    await go('/roster/1')
    await page.getByTestId('roster-check').waitFor()
    check('A wallet that does not keep the roster is offered no box to add members', (await page.getByTestId('roster-add').count()) === 0)
    await page.getByTestId('roster-check').click()
    await page.getByTestId('roster-answer').waitFor()
    check('A wallet whose code is on the roster is told yes', (await page.getByTestId('roster-answer').innerText()).startsWith('Yes. Your code is on this roster'))
    await go('/rosters')
    await page.getByTestId('roster-row-1').waitFor()
    check(
      'The list of rosters shows the name, the keeper and the number of members',
      /^1 · Reef divers\s+kept by 0x[0-9a-fA-F]+…[0-9a-fA-F]+ · 12 members$/.test((await page.getByTestId('roster-row-1').innerText()).trim()),
      await page.getByTestId('roster-row-1').innerText(),
    )
    await shot('rosters')

    await useDemo(2)
    await go('/launch')
    await page.getByTestId('launch-go').waitFor()
    await page.getByTestId('launch-name').fill('Kelp')
    await page.getByTestId('launch-symbol').fill('KELP')
    await page.getByTestId('launch-change-terms').click()
    await page.getByTestId('who-roster').click()
    await page.getByTestId('roster-id').fill('1')
    await page.getByTestId('roster-line').waitFor()
    check(
      'The form reads the roster from the chain and says who its members are to the launch',
      /^Roster 1, Reef divers, kept by 0x[0-9a-fA-F]+…[0-9a-fA-F]+\s*, has 12 members\. Only they can take tickets, each from one wallet; you cannot add anyone\./.test(
        (await page.getByTestId('roster-line').innerText()).replace(/\s+/g, ' '),
      ),
      await page.getByTestId('roster-line').innerText(),
    )
    await shot('launch-roster')
    await page.getByTestId('min-wallets').fill('13')
    await page.waitForFunction(() => document.querySelector('[data-testid="roster-problem"]')?.textContent?.includes('fewer than'))
    check(
      'A roster with fewer members than the round needs wallets is refused in words',
      (await page.getByTestId('roster-problem').innerText()) === 'This roster has 12 members, fewer than the 13 wallets the round needs.' &&
        (await page.getByTestId('launch-go').isDisabled()),
      await page.getByTestId('roster-problem').innerText(),
    )
    await page.getByTestId('min-wallets').fill('10')
    await page.getByTestId('claim-delay-0').click()
    await page.waitForFunction(() => !document.querySelector('[data-testid="launch-go"]')?.disabled)
    check(
      'The sentences before the button say whose the tickets are, and that three transactions are sent',
      (await page.getByTestId('launch-terms').innerText()).includes('Only the 12 members of roster 1 can take tickets') &&
        /Launch sends three transactions/.test(await page.getByTestId('launch-asks').innerText()),
      `${await page.getByTestId('launch-terms').innerText()} | ${await page.getByTestId('launch-asks').innerText()}`,
    )
    await shot('launch-roster')
    await page.getByTestId('launch-go').click()
    await page.waitForURL(/#\/launch\/0x[0-9a-fA-F]{40}$/, { timeout: 180_000 })
    await page.getByTestId('launch-named-line').waitFor({ timeout: 120_000 })
    const bound = page.url().match(/launch\/(0x[0-9a-fA-F]{40})$/)[1]
    const boundRound = (await page.getByTestId('launch-named-line').innerText()).match(/Round (\d+)/)[1]
    check(
      'One press creates the token bound to the roster, opens its round with the roster’s codes and names it, in three transactions',
      (await page.locator('[data-testid^="launch-tx-"]').count()) === 3 &&
        /Bound to roster 1 \(Reef divers\), kept by .* with 12 members\. Only its members can take tickets/.test(
          (await page.getByTestId('launch-roster').innerText()).replace(/\s+/g, ' '),
        ),
      await page.getByTestId('launch-roster').innerText(),
    )
    check('The token bound to a roster cannot be bought directly', !(await directBuy(bound)))
    await go(`/round/${boundRound}`)
    await page.getByTestId('roster-line').waitFor()
    check(
      'The round says its tickets are for the members of the roster, and that the opener cannot add anyone',
      /^Tickets are for the 12 members of roster 1 \(Reef divers\), kept by 0x[0-9a-fA-F]+…[0-9a-fA-F]+\s*\. The token fixed this when it was created; its opener cannot add anyone\.$/.test(
        (await page.getByTestId('roster-line').innerText()).replace(/\s+/g, ' ').trim(),
      ) &&
        (await page.getByTestId('roster-link').getAttribute('href')) === '#/roster/1' &&
        (await page.getByTestId('roster-broken').count()) === 0,
      await page.getByTestId('roster-line').innerText(),
    )
    await page.getByTestId('invitation-check').click()
    await page.getByTestId('invitation-result').waitFor()
    check(
      'The opener, who is not on the roster, cannot take a ticket in its own launch',
      (await page.getByTestId('invitation-result').innerText()).includes('whose members alone take tickets in this round'),
    )
    check('Its opener is offered no way to add a wallet or a code to it', (await page.getByTestId('invite-panel').count()) === 0)
    await shot('round-roster')
    await go('/roster/1')
    await page.getByTestId('roster-launches').locator('li').first().waitFor()
    check(
      'The roster lists the launch bound to it, with its opening round',
      (await page.getByTestId('roster-launches').innerText()).includes('KELP') &&
        (await page.getByTestId('roster-launches').locator(`a[href="#/round/${boundRound}"]`).count()) === 1,
      await page.getByTestId('roster-launches').innerText(),
    )
    // A member takes a ticket, with the proof that it holds one of the roster's codes.
    await useDemo(1)
    await go(`/round/${boundRound}`)
    await page.getByTestId('buy-panel').waitFor()
    await page.getByTestId('invitation-check').click()
    await page.getByTestId('invitation-result').waitFor()
    check('A member of the roster finds its invitation in the round', (await page.getByTestId('invitation-result').innerText()).includes("is on this round's list"))
    await page.getByTestId('buy').click()
    await toast('You hold 1 more ticket')
    await page.waitForFunction(() => Number(document.querySelector('[data-testid="tickets-sold"]')?.textContent) === 1)
    check('And takes a ticket in the launch bound to the roster', true)

    // The test network has a Rosters contract, so its pages offer rosters. No node is asked.
    const other = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    await other.route(/^https:/, (r) => r.abort())
    const there = await other.newPage()
    await there.goto(`${URL_}/?net=bscTestnet#/rosters`)
    await there.getByTestId('rosters-intro').waitFor()
    check(
      'On the test network, which has a Rosters contract, the page offers rosters and does not say they are missing',
      (await there.getByTestId('rosters-unavailable').count()) === 0 && (await there.getByTestId('roster-name').count()) === 1,
    )
    await other.close()
    await useDemo(0)
  }

  // ---- a phone 390 px wide: nothing scrolls sideways, and every link of the menu can be reached
  await page.setViewportSize({ width: 390, height: 844 })
  const launched = await page.evaluate(() =>
    Object.keys(localStorage)
      .find((k) => /^shoal\.launch\.\d+\.0x[0-9a-f]{40}\.0x[0-9a-f]{40}$/.test(k))
      ?.split('.')
      .pop(),
  )
  for (const route of [
    '/',
    '/round/1',
    '/round/6',
    '/round/8',
    '/round/9',
    '/new',
    '/launch',
    `/launch/${launched}`,
    '/invite',
    '/rosters',
    '/roster/1',
    '/pass',
    '/disclose',
    '/how',
    '/demo',
  ]) {
    await go(route)
    await page.locator('main, .wrap').first().waitFor()
    await page.waitForTimeout(400)
    if (route === '/new') {
      const wide = await page.evaluate(() => ({ page: document.documentElement.scrollWidth, screen: document.documentElement.clientWidth }))
      check('On a 390 px phone /new with the open choice does not scroll sideways', wide.page <= wide.screen, `${wide.page} px of content on ${wide.screen} px`)
      await shot('phone-new-open')
      // A token's note can be a whole sentence: the buttons that suggest tokens must wrap, not push the page wide.
      const long = await page.evaluate(() => {
        const buttons = [...document.querySelectorAll('[data-testid="token-suggestion"]')]
        for (const b of buttons) b.textContent = 'REEF, launched sealed under the rules for an opening round: its first buy was round 17'
        return { buttons: buttons.length, page: document.documentElement.scrollWidth, screen: document.documentElement.clientWidth }
      })
      check('Nor with long notes on the suggested tokens', long.buttons > 0 && long.page <= long.screen, `${long.buttons} buttons, ${long.page} px of content on ${long.screen} px`)
      await page.getByTestId('preset-sealed').click()
      await shot('phone-new-sealed')
      await page.getByTestId('preset-invited').click()
      await page.getByTestId('advanced').click()
      await page.waitForTimeout(300)
    }
    if (route === '/round/8') {
      await page.getByTestId('spend-panel').waitFor()
      await page.waitForTimeout(1500)
    }
    {
      // Every control says what it is to someone who cannot see it: its text, a label around it, or a name of its own.
      const nameless = await page.evaluate(() =>
        [...document.querySelectorAll('button, a[href], input, select, textarea, [role="tab"], summary')]
          .filter((e) => e.getClientRects().length > 0)
          .filter((e) => {
            const own = (e.getAttribute('aria-label') ?? '').trim() || (e.getAttribute('title') ?? '').trim() || (e.getAttribute('aria-labelledby') ?? '').trim()
            if (own) return false
            if (['INPUT', 'SELECT', 'TEXTAREA'].includes(e.tagName))
              return !(e.closest('label')?.textContent ?? '').trim() && !(e.id && document.querySelector(`label[for="${e.id}"]`))
            return !(e.textContent ?? '').trim()
          })
          .map((e) => `${e.tagName.toLowerCase()}${e.getAttribute('data-testid') ? `[${e.getAttribute('data-testid')}]` : `.${e.className}`}`),
      )
      check(`Every control on ${route.replace(/0x.*/, '<token>')} has a name`, nameless.length === 0, nameless.slice(0, 6).join(', '))
    }
    const wide = await page.evaluate(() => ({ page: document.documentElement.scrollWidth, screen: document.documentElement.clientWidth }))
    if (route === '/') await shot('phone')
    else await shot(`phone-${route.split('/')[1]}${route.startsWith('/round') ? `-${route.split('/')[2]}` : route.includes('0x') ? '-token' : ''}`)
    check(`On a 390 px phone ${route.replace(/0x.*/, '<token>')} does not scroll sideways`, wide.page <= wide.screen, `${wide.page} px of content on ${wide.screen} px`)
  }
  {
    await go('/')
    const links = page.locator('nav.mobile a')
    const boxes = await links.evaluateAll((els) =>
      els.map((e) => ({ text: e.textContent, left: e.getBoundingClientRect().left, right: e.getBoundingClientRect().right, shown: e.getBoundingClientRect().width > 0 })),
    )
    check(
      'On a phone the four links of the menu are on the screen, the live demo among them',
      boxes.length === 4 && boxes.every((b) => b.shown && b.left >= 0 && b.right <= 390) && boxes.some((b) => b.text === 'Live demo'),
      boxes.map((b) => `${b.text} ${Math.round(b.left)}-${Math.round(b.right)}`).join(', '),
    )
    await links.filter({ hasText: 'Live demo' }).click()
    await page.getByTestId('demo-run').waitFor()
    check('The live demo opens from the menu on a phone', true)
  }
} catch (e) {
  check('The run completed', false, e.message.split('\n')[0])
  console.log(e.stack?.split('\n').slice(0, 12).join('\n'))
  await shot('failure')
}

check('No page errors', errors.length === 0, errors.slice(0, 3).join(' | '))
await browser.close()
console.log(failures === 0 ? '\nall checks passed' : `\n${failures} check(s) FAILED`)
process.exit(failures === 0 ? 0 : 1)
