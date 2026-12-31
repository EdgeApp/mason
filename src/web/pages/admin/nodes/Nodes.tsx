// Nodes, on the master for managers and administrators, in one column: the
// paired nodes with their checklists and Edit, Pair a node (a worker, or a
// UDM conditioner by its `masonudm1:` key), the UDM conditioners, the
// permanent cloud nodes, the node types, then the host in every state and
// where it stores builds. Pairing and editing need `nodes.change`; the
// host's making, reconciling and removal `hosts.change` (administrators);
// cloud nodes and the host's storage `settings.change`. Every card loads,
// fails and empties on its own, and whatever changes its height eases, as
// the cards below it move with it. The nodes are read again every 30 seconds,
// for how busy each is. Pools are on the Cloud page.
import { useState, type JSX } from 'react'
import {
  asConditionerViews,
  CONDITIONERS_PATH,
} from '../../../../shared/api/conditioners.js'
import {
  asCloudAccountViews,
  CLOUD_ACCOUNTS_PATH,
} from '../../../../shared/api/cloud.js'
import { asNodeInfo, NODE_PATH } from '../../../../shared/api/node.js'
import {
  asCloudMachines,
  asHostSettings,
  asNodeCards,
  asNodeTypes,
  CLOUD_HOSTS_PATH,
  CLOUD_NODES_PATH,
  HOST_SETTINGS_PATH,
  NODE_CARDS_PATH,
  NODE_TYPES_PATH,
  type NodeCard,
} from '../../../../shared/api/nodes.js'
import type { Permission } from '../../../../shared/permissions.js'
import { usePolled } from '../../../hooks/usePolled.js'
import { useResource } from '../../../hooks/useResource.js'
import { Page } from '../../../layout/Page.js'
import { useShell } from '../../../layout/ShellContext.js'
import { useInvalidations } from '../../../live/LiveProvider.js'
import { Button } from '../../../ui/Button.js'
import { StorageCard } from '../storage.js'
import { CloudNodesCard } from './cloudNodes.js'
import { ConditionersSection } from './conditioners.js'
import { HostCard, hostStateOf } from './host.js'
import { EditNodeSheet, NodeList, PairNodeSheet } from './nodeCards.js'
import { NodeTypesCard } from './nodeTypes.js'
import type { Allowed } from './parts.js'

/** How long after each answer the nodes are read again: a node reads itself every 2 minutes. */
export const nodesPoll = { ms: 30_000 }

/** `/nodes`, the master only. */
export function NodesPage(): JSX.Element {
  const { session } = useShell()
  const invalidations = useInvalidations()
  const may = (permission: Permission): boolean =>
    session.permissions.includes(permission)
  const allowed: Allowed = {
    nodes: may('nodes.change'),
    hosts: may('hosts.change'),
    settings: may('settings.change'),
  }
  const nodes = usePolled(NODE_CARDS_PATH, asNodeCards, {
    everyMs: nodesPoll.ms,
    invalidatedBy: ['status'],
  })
  const conditioners = useResource(CONDITIONERS_PATH, asConditionerViews)
  const hosts = useResource(CLOUD_HOSTS_PATH, asCloudMachines)
  const cloudNodes = useResource(CLOUD_NODES_PATH, asCloudMachines)
  const accounts = useResource(CLOUD_ACCOUNTS_PATH, asCloudAccountViews)
  const types = useResource(NODE_TYPES_PATH, asNodeTypes)
  const origin = useResource(HOST_SETTINGS_PATH, asHostSettings)
  const node = useResource(NODE_PATH, asNodeInfo)
  const [pairing, setPairing] = useState(false)
  const [editing, setEditing] = useState<NodeCard | undefined>()
  const release = node.data?.release
  const hostNode = nodes.data?.find((entry) => entry.role === 'host')
  // The Host card says when a later read fails; the storage under it stays.
  const hostState = hostStateOf(hosts, origin, hostNode)
  const hostFailed = hosts.error ?? origin.error
  const readHost = (): void => {
    hosts.reload()
    origin.reload()
  }
  /** The host changed: it, its origin, the nodes and where it stores builds. */
  const hostChanged = (): void => {
    readHost()
    nodes.reload()
    invalidations.invalidate('storage')
  }
  return (
    <Page
      crumbs={[{ label: 'Nodes' }]}
      title="Nodes"
      description="The computers connected to this master, and the host."
      actions={
        allowed.nodes && (
          <Button
            variant="primary"
            icon="lan"
            aria-haspopup="dialog"
            onClick={() => setPairing(true)}
          >
            Pair a node
          </Button>
        )
      }
    >
      <div className="m-stack m-stack--lg">
        <NodeList
          read={nodes}
          canChange={allowed.nodes}
          onPair={() => setPairing(true)}
          onEdit={setEditing}
        />
        <ConditionersSection
          read={conditioners}
          canChange={allowed.nodes}
          onChanged={conditioners.reload}
        />
        <CloudNodesCard
          read={cloudNodes}
          accounts={accounts.data ?? []}
          canChange={allowed.settings}
          onChanged={() => {
            cloudNodes.reload()
            nodes.reload()
          }}
        />
        <NodeTypesCard read={types} />
        <HostCard
          state={hostFailed == null ? hostState : 'failed'}
          hosts={hosts}
          origin={origin}
          hostNode={hostNode}
          accounts={accounts}
          allowed={allowed}
          release={release}
          onChanged={hostChanged}
          retry={readHost}
        />
        {allowed.settings && (
          <StorageCard
            host={{
              state:
                hostState === 'cloud' || hostState === 'hand'
                  ? 'here'
                  : hostState,
              message: hostFailed?.message,
              retry: readHost,
            }}
          />
        )}
      </div>
      {allowed.nodes && (
        <>
          <PairNodeSheet
            open={pairing}
            release={release}
            onClose={() => setPairing(false)}
            onPaired={() => {
              nodes.reload()
              conditioners.reload()
            }}
          />
          <EditNodeSheet
            node={editing}
            onClose={() => setEditing(undefined)}
            onSaved={nodes.reload}
          />
        </>
      )}
    </Page>
  )
}
