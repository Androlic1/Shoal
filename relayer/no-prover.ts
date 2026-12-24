// The relayer never makes or checks a proof itself: the contract does, when the request is simulated.
// The Worker is built with this in place of the proving library, which does not load there.
const unused = (): never => {
  throw new Error('The relayer does not make or check proofs.')
}
export const generateProof = unused
export const verifyProof = unused
