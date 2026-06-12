# OXO Protocol
A Layer-1.5 protocol for BTC-backed EVM liquidity, DeFi modules, and testnet ZK rollup development.

Phase 1 uses a relayer + 3-of-5 multisig bridge custody model. Users self-custody oxoBTC on EVM; BTC reserves are managed by the bridge custody design. Mainnet readiness depends on third-party audit, final circuit/security review, and production deployment validation.

## Structure
- `/contracts`: Solidity smart contracts (e.g., oxo.sol, counter.sol deployed on Sepolia).
- `/docs`: Whitepaper and documentation.
- `/frontend`: Web interface (waitlist, dashboard).
- `/zk`: Zero-knowledge proof circuits.

## BTC deposit xpub

Backend deposit addresses are derived from a watch-only BTC account xpub and a per-user `deposit_index`.

Generate a testnet watch-only xpub:

```bash
node scripts/generate_btc_deposit_xpub.js --network=testnet
```

Set the printed `BTC_DEPOSIT_XPUB`, `BTC_NETWORK`, `BTC_DEPOSIT_DERIVATION`, and `BTC_DEPOSIT_ADDRESS_TYPE` values in the backend environment. Keep the printed mnemonic offline; it is the recovery secret for the deposit wallet.

## Contact
Website: oxoprotocol.com
Discord: [https://oxoprotocol.com/discord]
