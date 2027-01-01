import net from 'node:net'

/**
 * How long each address of a name has to accept a connection. Node allows
 * 250 ms before it gives the address up for the next one. On a line that an
 * upload fills, accepting takes longer than that, and a next address the
 * network has no route to (an IPv6 one, say) then fails the whole
 * connection. Three seconds hold a system's second try, a second after a
 * lost first packet.
 */
export const CONNECT_ATTEMPT_MS = 3000

/** Gives every outgoing connection of this process `CONNECT_ATTEMPT_MS` an address. */
export function allowSlowConnects(): void {
  net.setDefaultAutoSelectFamilyAttemptTimeout(CONNECT_ATTEMPT_MS)
}
