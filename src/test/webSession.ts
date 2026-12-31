import assert from 'node:assert/strict'
import { clientPasswordHash } from '../auth/passwordKdf.js'
import {
  clientParameters,
  DEFAULT_PASSWORD_COSTS,
  type ArgonParameters,
} from '../auth/passwordProtocol.js'
import { pinnedFetch } from '../node/pinnedFetch.js'
import type { RunningNode } from '../node/serve.js'

/** A person's new password, as a browser sends it. */
export async function newPassword(
  password: string,
): Promise<{ clientHash: string; clientParameters: ArgonParameters }> {
  const parameters = clientParameters('a1'.repeat(16), DEFAULT_PASSWORD_COSTS)
  return {
    clientHash: await clientPasswordHash(password, parameters),
    clientParameters: parameters,
  }
}

export interface WebReply {
  status: number
  text: string
}

/** A browser signed in to a node: its cookie, and its proof on each change. */
export interface WebSession {
  username: string
  request(
    method: string,
    route: string,
    body?: unknown,
    /** Headers over the browser's own; an undefined one is left out. */
    headers?: Record<string, string | undefined>,
  ): Promise<WebReply>
}

/** Signs a person in over HTTP, as the sign-in page does. */
export async function signInAs(
  node: RunningNode,
  username: string,
  password: string,
): Promise<WebSession> {
  const origin = node.web!.url.replace(/\/\/[^:]+:/, '//127.0.0.1:')
  const send = async (
    method: string,
    route: string,
    body: unknown,
    headers: Record<string, string | undefined>,
  ): Promise<WebReply & { cookie: string }> => {
    const response = await pinnedFetch(
      origin + route,
      {
        method,
        headers: Object.fromEntries(
          Object.entries({
            ...(body === undefined
              ? {}
              : { 'content-type': 'application/json' }),
            ...headers,
          }).filter((entry): entry is [string, string] => entry[1] != null),
        ),
        ...(body === undefined
          ? {}
          : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
      },
      node.web!.certificate?.pin,
    )
    return {
      status: response.status,
      text: await response.text(),
      cookie: (response.headers.get('set-cookie') ?? '').split(';')[0]!,
    }
  }
  const parameters = await send(
    'POST',
    '/api/v2/session/parameters',
    { identifier: username },
    {},
  )
  const reply = await send(
    'POST',
    '/api/v2/session',
    {
      identifier: username,
      clientHash: await clientPasswordHash(
        password,
        JSON.parse(parameters.text),
      ),
    },
    {},
  )
  assert.equal(reply.status, 200, reply.text)
  const { csrf } = JSON.parse(reply.text) as { csrf: string }
  return {
    username,
    request: async (method, route, body, headers = {}): Promise<WebReply> => {
      const { status, text } = await send(method, route, body, {
        cookie: reply.cookie,
        ...(method === 'GET' ? {} : { origin, 'x-mason-csrf': csrf }),
        ...headers,
      })
      return { status, text }
    },
  }
}
