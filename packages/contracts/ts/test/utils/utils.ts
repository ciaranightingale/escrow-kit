import { expect } from "bun:test";
import { AztecAddress } from "@aztec/aztec.js/addresses";
import { Fr } from "@aztec/aztec.js/fields";
import { createAztecNodeClient, type AztecNode } from "@aztec/aztec.js/node";
import { EmbeddedWallet } from "@aztec/wallets/embedded";
import { getInitialTestAccountsData } from "@aztec/accounts/testing";
import {
    deployTokenContract,
    TOKEN_METADATA,
} from "@escrow-kit/contracts";
import {
    OTCEscrowContract,
    TokenContract,
    TokenContractArtifact,
} from "@escrow-kit/contracts/artifacts";

/**
 * Default Aztec node URL used by the test suite.
 *
 * Override with `AZTEC_NODE_URL` to point at a remote node; defaults to the
 * `aztec start --local-network` URL.
 */
export const AZTEC_NODE_URL = process.env.AZTEC_NODE_URL ?? "http://localhost:8080";

/**
 * Lightweight handle for a test wallet — bundles the embedded wallet object
 * with its registered address and a human-readable label for diagnostics.
 */
export type TestWallet = {
    label: string;
    wallet: EmbeddedWallet;
    address: AztecAddress;
};

/**
 * Connect to the running Aztec node at {@link AZTEC_NODE_URL}.
 *
 * @returns An `AztecNode` client.
 */
export async function connectNode(): Promise<AztecNode> {
    return createAztecNodeClient(AZTEC_NODE_URL);
}

/**
 * Spin up an ephemeral PXE-backed `EmbeddedWallet` for one of the bundled
 * deterministic test accounts.
 *
 * Proving is disabled by default so demos run in seconds instead of minutes.
 *
 * @param node - Connected Aztec node.
 * @param label - Human-readable label for log lines / errors.
 * @param accountIndex - Index into `getInitialTestAccountsData()` (0-2 are funded by localnet).
 * @param proverEnabled - Enable real proving (slow); leave `false` for demo flows.
 * @returns A {@link TestWallet}.
 */
export async function setupWallet(
    node: AztecNode,
    label: string,
    accountIndex: number,
    proverEnabled = false,
): Promise<TestWallet> {
    const wallet = await EmbeddedWallet.create(node, {
        ephemeral: true,
        pxeConfig: { proverEnabled },
    });
    const accountsData = await getInitialTestAccountsData();
    const account = accountsData[accountIndex];
    const registeredAccount = await wallet.createSchnorrAccount(
        account.secret,
        account.salt,
        account.signingKey,
    );
    return { label, wallet, address: registeredAccount.address };
}

/**
 * Deploy the two demo tokens (a USDC-shaped sell token and an ETH-shaped buy
 * token) from a single deployer wallet.
 *
 * @param deployer - Wallet that pays for and owns the minter role on both tokens.
 * @returns The deployed `TokenContract` handles.
 */
export async function deployDemoTokens(
    deployer: TestWallet,
): Promise<{ sellToken: TokenContract; buyToken: TokenContract }> {
    const { contract: sellToken } = await deployTokenContract(
        deployer.wallet,
        deployer.address,
        TOKEN_METADATA.usdc,
    );
    const { contract: buyToken } = await deployTokenContract(
        deployer.wallet,
        deployer.address,
        TOKEN_METADATA.eth,
    );
    return { sellToken, buyToken };
}

/**
 * Register an existing token contract instance into another participant's
 * wallet so they can form private calls against it. Optionally register one
 * or more senders (the addresses whose minted/transferred notes this wallet
 * should auto-decrypt) — required for the wallet to discover notes it didn't
 * originate.
 *
 * @param wallet - Wallet that needs to see the token.
 * @param node - Connected node used to fetch the on-chain instance.
 * @param tokenAddress - The token's deployed address.
 * @param senders - Addresses to register as private-note senders for this wallet.
 * @returns A `TokenContract` bound to `wallet`.
 */
export async function registerTokenFor(
    wallet: EmbeddedWallet,
    node: AztecNode,
    tokenAddress: AztecAddress,
    senders: AztecAddress[] = [],
): Promise<TokenContract> {
    const instance = await node.getContract(tokenAddress);
    if (!instance) throw new Error(`Token not found at ${tokenAddress.toString()}`);
    await wallet.registerContract(instance, TokenContractArtifact);
    for (const sender of senders) {
        await wallet.registerSender(sender, `sender-${sender.toString().slice(0, 10)}`);
    }
    return TokenContract.at(tokenAddress, wallet);
}

/**
 * Mint a private balance of `amount` to `recipient` from the token's minter.
 *
 * The recipient's wallet must already have the minter registered as a sender,
 * otherwise the encrypted note won't be discovered. See {@link registerTokenFor}.
 *
 * @param token - Token contract (must be wallet-bound to the minter).
 * @param minter - The minter address; used as the `from` for the call.
 * @param recipient - The address to credit privately.
 * @param amount - Amount to mint (in token base units).
 */
export async function mintPrivate(
    token: TokenContract,
    minter: AztecAddress,
    recipient: AztecAddress,
    amount: bigint,
): Promise<void> {
    await token.methods
        .mint_to_private(recipient, amount)
        .send({ from: minter });
}

/**
 * Assert that `wallet` privately observes exactly `expected` units of `token`
 * for `owner`.
 *
 * @param wallet - Wallet doing the simulation.
 * @param owner - Address whose private balance is being measured.
 * @param token - Token contract to query.
 * @param expected - Expected private balance in base units.
 */
export async function expectPrivateBalance(
    wallet: EmbeddedWallet,
    owner: AztecAddress,
    token: TokenContract,
    expected: bigint,
    label?: string,
): Promise<void> {
    const { result: balance } = await token.withWallet(wallet).methods
        .balance_of_private(owner).simulate({ from: owner });
    const tag = label ?? `${owner.toString().slice(0, 10)}@${token.address.toString().slice(0, 10)}`;
    expect(balance, `${tag} balance ${balance} != expected ${expected}`).toBe(expected);
}

/**
 * Assert that the escrow's `StateNote` is in the given lifecycle phase.
 *
 * @param escrow - Escrow contract handle (will be re-bound to `wallet`).
 * @param wallet - Wallet that has the escrow's secret key registered.
 * @param expected - Expected phase field (use the PHASE_* constants from Noir).
 */
export async function expectPhase(
    escrow: OTCEscrowContract,
    wallet: EmbeddedWallet,
    expected: bigint,
): Promise<void> {
    const { result } = await escrow.withWallet(wallet)
        .methods.get_state().simulate({ from: escrow.address });
    expect((result as { phase: bigint }).phase).toBe(expected);
}

/**
 * Convenience wrapper around `await expect(...).rejects.toThrow(...)` so test
 * cases can assert on a substring of the revert message without ceremony.
 *
 * @param promise - The pending tx/simulation that should reject.
 * @param matcher - Substring or RegExp the error message must include.
 */
export async function expectRejects(
    promise: Promise<unknown>,
    matcher: string | RegExp,
): Promise<void> {
    await expect(promise).rejects.toThrow(matcher as never);
}

/**
 * Lifecycle phase constants — mirror the Noir globals in
 * `src/types/state_note.nr` so test assertions read naturally.
 */
export const PHASE = {
    OPEN: 0n,
    VOID: 1n,
    ACCEPTED: 2n,
    SETTLEMENT_IN_PROGRESS: 3n,
    FILLED: 4n,
} as const;

/**
 * Re-export `Fr` so test files can sample role secrets without an extra
 * `@aztec/aztec.js/fields` import.
 */
export { Fr };
