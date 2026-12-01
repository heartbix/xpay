/**
 * Sweeps MockUSDT held at hub-derived addresses back into the hub wallet.
 *
 * The demo traffic leaves one UTXO per settle at each crowd address, so the
 * tokens pile up outside the vault while the hub wallet keeps funding new
 * credits. This script derives each address from HUB_MNEMONIC, sends its full
 * MUSDT balance to the hub wallet, and reports what moved.
 *
 * Dry run by default. Pass --execute to actually submit transfers.
 */
import { DUST_AMOUNT, MINIMAL_CONTRACT_DEPOSIT, web3 } from '@alephium/web3'
import { PrivateKeyWallet } from '@alephium/web3-wallet'
import { deriveHDWalletPrivateKeyForGroup } from '@alephium/web3-wallet'
import { readMnemonic } from './addresses'
import { listUsers } from './store'

const EXECUTE = process.argv.includes('--execute')

function nodeUrl(): string {
  return (
    process.env.ALEPHIUM_NODE_URL ??
    (process.env.ALEPHIUM_NETWORK === 'mainnet'
      ? 'https://node.mainnet.alephium.org'
      : 'https://node.testnet.alephium.org')
  )
}

function alphMnemonic(): string {
  const m = readMnemonic('HUB_ALPH_MNEMONIC') || readMnemonic('HUB_MNEMONIC')
  if (!m) throw new Error('HUB_MNEMONIC missing')
  return m
}

function walletFrom(mnemonic: string, fromIndex: number): PrivateKeyWallet {
  const [privateKey] = deriveHDWalletPrivateKeyForGroup(mnemonic, 0, 'default', fromIndex)
  return new PrivateKeyWallet({ privateKey })
}

function walletForAddress(mnemonic: string, address: string, storedIndex: number): PrivateKeyWallet | undefined {
  const atStored = walletFrom(mnemonic, storedIndex)
  if (atStored.address === address) return atStored
  for (let i = 0; i < 60; i++) {
    const w = walletFrom(mnemonic, i)
    if (w.address === address) return w
  }
  return undefined
}

function formatMusdt(atomic: bigint): string {
  const whole = atomic / 1_000_000n
  const frac = (atomic % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '')
  return frac ? `${whole}.${frac}` : whole.toString()
}

async function main() {
  web3.setCurrentNodeProvider(nodeUrl())
  const node = web3.getCurrentNodeProvider()
  const mnemonic = alphMnemonic()

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { loadDeployments } = require('my-contracts/deployments') as {
    loadDeployments: (network: 'devnet' | 'testnet' | 'mainnet') => {
      contracts: { MockUSDT: { contractInstance: { contractId: string } } }
    }
  }
  const network = (process.env.ALEPHIUM_NETWORK ?? 'testnet') as 'devnet' | 'testnet' | 'mainnet'
  const usdtId = loadDeployments(network).contracts.MockUSDT.contractInstance.contractId

  const hubKey = process.env.HUB_ALPH_PRIVATE_KEY?.trim()
  if (!hubKey) throw new Error('HUB_ALPH_PRIVATE_KEY missing')
  const hubWallet = new PrivateKeyWallet({ privateKey: hubKey })
  const hubAddress = hubWallet.address

  console.log(`mode      : ${EXECUTE ? 'EXECUTE' : 'dry run (pass --execute to send)'}`)
  console.log(`network   : ${network}`)
  console.log(`hub wallet: ${hubAddress}`)
  console.log('')

  const targets = listUsers().filter((u) => u.alphAddress && u.alphAddress !== hubAddress)
  let grandTotal = 0n
  let moved = 0

  for (const user of targets) {
    const address = user.alphAddress!
    const wallet = walletForAddress(mnemonic, address, user.alphDerivationIndex ?? 0)
    if (!wallet) {
      console.log(`  ${(user.email || user.userId).padEnd(28)} SKIP (no HD match)`)
      continue
    }

    let balance = 0n
    try {
      const res = await node.addresses.getAddressesAddressUtxos(address)
      const list = Array.isArray(res) ? res : ((res as { utxos?: unknown[] }).utxos ?? [])
      for (const u of list as { tokens?: { id: string; amount: string }[] }[]) {
        for (const t of u.tokens ?? []) if (t.id === usdtId) balance += BigInt(t.amount)
      }
    } catch (e: any) {
      console.log(`  ${(user.email || user.userId).padEnd(28)} SKIP (${String(e?.message).slice(0, 40)})`)
      continue
    }

    if (balance <= 0n) {
      console.log(`  ${(user.email || user.userId).padEnd(28)} 0 MUSDT`)
      continue
    }

    grandTotal += balance
    const label = (user.email || user.userId).padEnd(28)
    if (!EXECUTE) {
      console.log(`  ${label} ${formatMusdt(balance).padStart(12)} MUSDT  (would send)`)
      continue
    }

    try {
      const result = await wallet.signAndSubmitTransferTx({
        signerAddress: address,
        destinations: [{ address: hubAddress, attoAlphAmount: DUST_AMOUNT, tokens: [{ id: usdtId, amount: balance }] }]
      })
      moved++
      console.log(`  ${label} ${formatMusdt(balance).padStart(12)} MUSDT  tx=${result.txId}`)
    } catch (e: any) {
      console.log(`  ${label} ${formatMusdt(balance).padStart(12)} MUSDT  FAILED: ${String(e?.message).slice(0, 60)}`)
    }
  }

  console.log('')
  console.log(`total found : ${formatMusdt(grandTotal)} MUSDT`)
  if (EXECUTE) console.log(`transfers   : ${moved}`)
  else console.log('re-run with --execute to move these balances')
}

main().catch((e) => {
  console.error('consolidate failed:', e?.message ?? e)
  process.exit(1)
})
