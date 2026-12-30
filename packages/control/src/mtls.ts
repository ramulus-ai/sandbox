// SPDX-License-Identifier: AGPL-3.0-only

import { TLSSocket } from "node:tls"
import { requireState } from "./domain/model.ts"

const sockets = new WeakMap<NodePeer, TLSSocket>()
declare const peerBrand: unique symbol
export interface NodePeer {
  readonly [peerBrand]: true
  readonly fingerprint: string
}

// Call only on the accepted server socket. An HTTP header, JSON payload or
// previously detached certificate can never manufacture a live peer.
export function authenticateNode(socket: TLSSocket): NodePeer {
  const fingerprint = verifiedFingerprint(socket)
  const peer = Object.freeze({ fingerprint }) as NodePeer
  sockets.set(peer, socket)
  return peer
}
function verifiedFingerprint(socket: TLSSocket | undefined) {
  requireState(
    socket instanceof TLSSocket &&
      socket.encrypted &&
      socket.authorized &&
      !socket.destroyed &&
      socket.writable &&
      socket.getX509Certificate(),
    401,
    "mtls_required",
  )
  const cert = socket.getPeerX509Certificate()
  requireState(
    cert && Date.parse(cert.validTo) > Date.now() && Date.parse(cert.validFrom) <= Date.now(),
    401,
    "mtls_required",
  )
  return cert.fingerprint256.replaceAll(":", "").toLowerCase()
}

export function fingerprint(peer: NodePeer) {
  const pin = verifiedFingerprint(sockets.get(peer))
  requireState(pin === peer.fingerprint, 401, "mtls_required")
  return pin
}
