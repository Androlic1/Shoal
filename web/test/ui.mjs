// Drives the site in a real browser against the local copy of BNB Chain that
// scripts/local.ts sets up (rounds 1 bought, 2 failed, 3 ready, 4 open, 5 open and paid in test dollars).
//   URL=http://127.0.0.1:5173 node web/test/ui.mjs
import { createRequire } from 'node:module'
const { chromium } = createRequire(import.meta.url)('playwright')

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
const page = await context.newPage()
const errors = []
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
page.on('console', (m) => m.type() === 'error' && errors.push(`console: ${m.text().slice(0, 300)}`))
page.setDefaultTimeout(60_000)
const go = async (route) => {
  await page.goto(`${URL_}/#${route}`)
  await page.waitForLoadState('domcontentloaded')
}
const shot = async (name) => SHOTS && (await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true }))
const toast = (text) => page.locator('.toast', { hasText: text }).first().waitFor({ timeout: 120_000 })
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
  check('The home page lists the five rounds', (await page.locator('[data-testid^="round-card-"]').count()) === 5)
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
  check('A bought round says how many wallets were in it', /wallets? took this round's \d+ tickets/.test(await page.getByTestId('wallet-count').innerText()))
  check('Demo wallet 1 holds three unclaimed tickets in round 1', /3 ticket.*3 still/s.test(await page.getByTestId('ticket-status').innerText()))
  check('Claiming is blocked until a destination is set', await page.getByTestId('spend').isDisabled())
  await page.getByTestId('make-fresh').click()
  const fresh = (await page.getByTestId('fresh-address').innerText()).trim()
  check('A new wallet is made', /^0x[0-9a-fA-F]{40}$/.test(fresh))
  check('Claiming waits until the key is saved', await page.getByTestId('spend').isDisabled())
  await page.getByTestId('saved').check()
  await page.getByRole('button', { name: 'One fewer' }).click()
  await page.getByRole('button', { name: 'One fewer' }).click()
  await page.waitForFunction(() => document.querySelector('[data-testid="gift-terms"]')?.textContent?.includes('The relayer adds'))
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
  await page.getByRole('button', { name: 'One fewer' }).click()
  await page.getByTestId('later').check()
  check('The form says what holding a claim does', (await page.getByTestId('later-terms').innerText()).includes('picks at random'))
  const handed = Date.now()
  await page.getByTestId('spend').click()
  await page.getByTestId('waiting').locator('li').first().waitFor({ timeout: 120_000 })
  check('The relayer holds the claim and nothing is sent yet', (await page.getByTestId('done').locator('li').count()) === 1)
  check('The held ticket is not offered again', /\b1\b/.test(await page.getByTestId('spend').innerText()) || (await page.getByRole('button', { name: 'One fewer' }).count()) === 0)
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
  await page.getByTestId('observe').click()
  await page.getByTestId('observe-result').waitFor({ timeout: 120_000 })
  const observed = await page.getByTestId('observe-result').innerText()
  check(
    'The observer ties the directly sent claim to its wallet, and not the relayed ones',
    /^1 of \d+ receiving address(es)? is tied/.test(observed) && observed.includes('the paying wallet sent the claim itself'),
    observed.slice(0, 90),
  )
  check('The round passes its checks in the browser', (await page.getByTestId('audit-result').innerText()).startsWith('All '))
  await shot('round-audit')

  // ---- a failed round: the payment comes back
  await go('/round/2')
  await page.getByTestId('spend-panel').waitFor()
  await page.getByTestId('ticket-status').waitFor()
  await page.getByTestId('via-direct').click()
  await page.getByTestId('spend').click()
  await toast('2 tickets paid back')
  check('A failed round pays its tickets back', true)

  // ---- a wallet with no ticket
  await useDemo(2)
  await go('/round/2')
  await page.getByTestId('unlock').click()
  await page.locator('.note', { hasText: 'holds no ticket' }).waitFor()
  check('A wallet with no ticket in the round is told so', true)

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

  // ---- opening a round
  await go('/new')
  await page.getByTestId('token-status').waitFor()
  check('OpenFour confirms the suggested token', (await page.getByTestId('token-status').innerText()).includes('is trading on OpenFour'))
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

  // ---- the whole story on one button
  await go('/demo')
  await page.getByTestId('demo-run').click()
  await page.getByTestId('demo-result').waitFor({ timeout: 300_000 })
  const states = await page.locator('[data-testid^="demo-step-"]').evaluateAll((els) => els.map((e) => e.getAttribute('data-state')))
  check(
    'The live demo finishes every step',
    states.every((s) => s === 'done'),
    states.join(','),
  )
  check('It ends with five receiving addresses', (await page.getByTestId('demo-result').locator('ul').nth(1).locator('li').count()) === 5)
  await shot('demo')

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
} catch (e) {
  check('The run completed', false, e.message.split('\n')[0])
  console.log(e.stack?.split('\n').slice(0, 12).join('\n'))
  await shot('failure')
}

check('No page errors', errors.length === 0, errors.slice(0, 3).join(' | '))
await browser.close()
console.log(failures === 0 ? '\nall checks passed' : `\n${failures} check(s) FAILED`)
process.exit(failures === 0 ? 0 : 1)
