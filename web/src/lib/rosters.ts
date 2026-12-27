import type { Address } from 'viem'
import { readInvitationRoot, rosterRuleBroken } from '../../../sdk/src/launch'
import { readSealedLaunch, type SealedLaunch } from '../../../sdk/src/openfour'
import { readRoster, readRosters, type Roster } from '../../../sdk/src/rosters'
import type { Round } from '../../../sdk/src/round'
import { network } from '../config'
import { publicClient } from './chain'
import { usePolled } from './hooks'

/// The Rosters contract of this network; null where none is deployed, and rosters are then not offered.
export const rostersAt: Address | null = network.rosters ?? null

/// A roster's number as it is typed; null for anything else.
export function readRosterNumber(text: string): bigint | null {
  const t = text.trim()
  return /^[1-9]\d{0,11}$/.test(t) ? BigInt(t) : null
}

/// One roster, read now and again. `roster` is undefined while it is being read, and null if there is none with this number.
export function useRoster(id: bigint | null, at: Address | null = rostersAt): { roster: Roster | null | undefined; error: string | null; reload: () => void } {
  const { data, error, reload } = usePolled(async () => (id === null || !at ? { roster: null } : { roster: await readRoster(publicClient, at, id) }), 8_000, [id?.toString(), at])
  return { roster: id === null || !at ? null : data ? data.roster : undefined, error, reload }
}

/// Every roster of this network, newest first; null while they are being read.
export function useRosters(on = true): { rosters: Roster[] | null; error: string | null; reload: () => void } {
  const { data, error, reload } = usePolled(async () => (on && rostersAt ? readRosters(publicClient, rostersAt) : []), 10_000, [on])
  return { rosters: data, error, reload }
}

/// How a round stands to the roster its token is bound to.
export type RosterBinding = {
  sealed: SealedLaunch
  roster: Roster
  /// Whether the round is the token's opening round; otherwise it is a round of the opener's that could still be named.
  opening: boolean
  /// Why the round does not carry the roster's list, in words; null if it does. For the opening round: whether its
  /// list is still the one it was named with.
  broken: string | null
}

/// For a round of a sealed token bound to a roster: the roster, and whether the round carries its list. Null for
/// any other round, and while it is being read.
export function useRosterBinding(round: Pick<Round, 'id' | 'token' | 'creator' | 'invited' | 'invitations' | 'maxPerWallet' | 'maxTickets' | 'commitEnd'>): RosterBinding | null {
  const { data } = usePolled(
    async (): Promise<{ binding: RosterBinding | null }> => {
      const sealed = await readSealedLaunch(publicClient, network.registry, round.token, network.shoal)
      if (!sealed || sealed.roster === 0n || !sealed.rosters) return { binding: null }
      const opening = sealed.openingRound === round.id
      const candidate = sealed.openingRound === 0n && sealed.opener.toLowerCase() === round.creator.toLowerCase()
      if (!opening && !candidate) return { binding: null }
      const [roster, root] = await Promise.all([readRoster(publicClient, sealed.rosters, sealed.roster), readInvitationRoot(publicClient, network.shoal, round.id)])
      if (!roster) return { binding: null }
      const broken = opening
        ? round.invited === 0 && root === sealed.rosterRoot
          ? null
          : "This round's list is no longer the one it was named with: its opener added to it afterwards."
        : rosterRuleBroken(sealed.roster, round, root, roster.root, (await publicClient.getBlock()).timestamp)
      return { binding: { sealed, roster, opening, broken } }
    },
    15_000,
    [round.id.toString(), round.token, round.creator, round.invited, round.invitations],
  )
  return data?.binding ?? null
}
