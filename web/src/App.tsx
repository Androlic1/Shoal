import { useEffect, useState } from 'react'
import { Header } from './components/Header'
import { ToastProvider } from './components/ui'
import { deployed, network } from './config'
import { WalletProvider } from './lib/wallet'
import { DemoPage } from './pages/Demo'
import { Home } from './pages/Home'
import { How } from './pages/How'
import { NewRound } from './pages/NewRound'
import { DisclosePage } from './pages/Disclose'
import { InvitePage } from './pages/Invite'
import { LaunchPage } from './pages/Launch'
import { PassPage } from './pages/Pass'
import { RosterPage, RostersPage } from './pages/Rosters'
import { RoundPage } from './pages/Round'

function useRoute(): string {
  const read = () => window.location.hash.replace(/^#/, '') || '/'
  const [route, setRoute] = useState(read)
  useEffect(() => {
    const on = () => {
      setRoute(read())
      window.scrollTo(0, 0)
    }
    window.addEventListener('hashchange', on)
    return () => window.removeEventListener('hashchange', on)
  }, [])
  return route
}

function Page({ route }: { route: string }) {
  if (!deployed && route !== '/how') {
    return (
      <div className="card center stack">
        <h2>Shoal is not deployed on {network.name} yet</h2>
        <p className="muted">This build has no contract address for this network. How it works is still worth a read.</p>
        <div>
          <a className="btn" href="#/how">
            How it works
          </a>
        </div>
      </div>
    )
  }
  const round = /^\/round\/(\d{1,12})$/.exec(route)
  if (round) return <RoundPage key={round[1]} id={BigInt(round[1]!)} />
  const launch = /^\/launch(?:\/(0x[0-9a-fA-F]{40}))?$/.exec(route)
  if (launch) return <LaunchPage token={(launch[1] as `0x${string}` | undefined) ?? null} />
  if (route === '/new') return <NewRound />
  const forRound = /^\/(pass|disclose)(?:\/(\d{1,12}))?$/.exec(route)
  if (forRound) return forRound[1] === 'pass' ? <PassPage key={route} round={forRound[2] ?? ''} /> : <DisclosePage key={route} round={forRound[2] ?? ''} />
  if (route === '/invite') return <InvitePage />
  if (route === '/rosters') return <RostersPage />
  const roster = /^\/roster\/([1-9]\d{0,11})$/.exec(route)
  if (roster) return <RosterPage key={roster[1]} id={BigInt(roster[1]!)} />
  if (route === '/how') return <How />
  if (route === '/demo') return <DemoPage />
  if (route === '/') return <Home />
  return (
    <div className="card center stack">
      <h2>There is no page here</h2>
      <div>
        <a className="btn" href="#/">
          Back to the rounds
        </a>
      </div>
    </div>
  )
}

export function App() {
  const route = useRoute()
  return (
    <ToastProvider>
      <WalletProvider>
        <Header route={route} />
        <main>
          <div className="wrap">
            <Page route={route} />
          </div>
        </main>
        <footer>
          <div className="wrap">
            <nav className="foot-links" aria-label="More">
              <a href="#/launch">Sealed launch</a>
              <a href="#/invite">Invitations</a>
              <a href="#/rosters">Rosters</a>
              <a href="#/pass">Backer pass</a>
              <a href="#/disclose">Disclose a ticket</a>
            </nav>
            <span>
              Shoal. Open source, MIT licence. No owner, no upgrade, no pause. Built on{' '}
              <a href="https://openfour.dev" target="_blank" rel="noreferrer">
                OpenFour
              </a>{' '}
              and{' '}
              <a href="https://semaphore.pse.dev" target="_blank" rel="noreferrer">
                Semaphore
              </a>
              .
            </span>
          </div>
        </footer>
      </WalletProvider>
    </ToastProvider>
  )
}
