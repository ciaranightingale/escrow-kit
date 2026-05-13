import { beforeAll, describe, test } from "bun:test";
import type { AztecNode } from "@aztec/aztec.js/node";
import {
    createManifestKeyPair,
    deployEscrowContract,
    EscrowManifest,
    fillOTCOrder,
    getOrderFilledEvent,
    precision,
    retrieveRoleSecret,
    voidEscrow,
} from "@escrow-kit/contracts";
import { OTCEscrowContract, TokenContract } from "@escrow-kit/contracts/artifacts";
import {
    connectNode,
    deployDemoTokens,
    expectPhase,
    expectPrivateBalance,
    expectRejects,
    Fr,
    mintPrivate,
    PHASE,
    registerTokenFor,
    setupWallet,
    type TestWallet,
} from "./utils/utils.js";

/**
 * End-to-end demo of the OTC private escrow on a local Aztec node.
 *
 * The maker offers USDC for ETH; the taker fills the order. Both balance
 * deltas, the on-chain phase transition, and the `OrderFilled` private event
 * are checked against expected values. A void path and a manifest-handoff
 * path are included to round out the demo.
 */
describe("private OTC escrow demo", () => {
    let node: AztecNode;
    let maker: TestWallet;
    let taker: TestWallet;

    // Sell side: 1000 USDC (6 decimals). Buy side: 0.5 ETH (18 decimals).
    const sellAmount = precision(1000n, 6n);
    const buyAmount = precision(5n, 17n);

    beforeAll(async () => {
        node = await connectNode();
        // Test account 0 = maker, 1 = taker. Account 2 is available for a third party.
        maker = await setupWallet(node, "maker", 0);
        taker = await setupWallet(node, "taker", 1);
    });

    describe("atomic happy path", () => {
        test("maker funds escrow on deploy, taker fills, balances and phase update", async () => {
            // Step 1: Maker deploys both demo tokens and mints themselves enough sell-side liquidity.
            const { sellToken: makerSellToken, buyToken: makerBuyToken } =
                await deployDemoTokens(maker);
            await mintPrivate(makerSellToken, maker.address, maker.address, sellAmount);

            // Step 2: Taker registers the same tokens against their wallet, with the maker registered as a
            //         sender so the taker's PXE will auto-decrypt notes originated by the maker (the minter
            //         on this token, and the eventual sender of the sell tokens via the escrow's fill).
            const takerSellToken = await registerTokenFor(
                taker.wallet, node, makerSellToken.address, [maker.address],
            );
            const takerBuyToken = await registerTokenFor(
                taker.wallet, node, makerBuyToken.address, [maker.address],
            );
            await mintPrivate(makerBuyToken, maker.address, taker.address, buyAmount);

            await expectPrivateBalance(maker.wallet, maker.address, makerSellToken, sellAmount);
            await expectPrivateBalance(taker.wallet, taker.address, takerBuyToken, buyAmount);

            // Step 3: Maker deploys the escrow as a secret contract; the constructor pulls the
            //         sell-side funds from the maker into the contract via a private authwit.
            const { contract: makerEscrow, manifest, creatorRoleSecret } =
                await deployEscrowContract(
                    maker.wallet,
                    maker.address,
                    makerSellToken.address,
                    sellAmount,
                    makerBuyToken.address,
                    buyAmount,
                );

            await expectPrivateBalance(maker.wallet, maker.address, makerSellToken, 0n);
            await expectPhase(makerEscrow, maker.wallet, PHASE.OPEN);

            // Step 4: Maker hands the escrow manifest to the taker over an encrypted channel.
            //         The taker derives a transport key, the maker encrypts to it, the taker decrypts.
            const takerTransport = createManifestKeyPair();
            const ciphertext = manifest.encrypt(takerTransport.publicKey);
            const takerManifest = EscrowManifest.decrypt(ciphertext, takerTransport.privateKey);
            const takerEscrow = await takerManifest.register(taker.wallet);

            // Step 5: Maker recovers their role-secret via the private RoleAdded event for audit.
            const recovered = await retrieveRoleSecret(
                maker.wallet, node, makerEscrow, maker.address, manifest.createdBlockNumber,
            );
            if (recovered !== creatorRoleSecret.toBigInt()) {
                throw new Error("recovered role secret does not match what we sampled");
            }

            // Step 6: Taker atomically fills: their ETH lands at the maker's partial-note commitment,
            //         the maker's USDC unlocks to the taker, and the StateNote moves to FILLED.
            await fillOTCOrder(taker.wallet, taker.address, takerEscrow, takerBuyToken, buyAmount, {
                send: { from: taker.address, additionalScopes: [takerEscrow.address] },
            });

            await expectPrivateBalance(taker.wallet, taker.address, takerSellToken, sellAmount);
            await expectPrivateBalance(taker.wallet, taker.address, takerBuyToken, 0n);
            await expectPhase(takerEscrow, taker.wallet, PHASE.FILLED);

            // Step 7: Confirm the OrderFilled private event was emitted to the escrow's scope.
            // Query from the taker's wallet — taker submitted the fill tx so their PXE is guaranteed
            // to have indexed the block, and they share the escrow's secret-contract scope.
            const event = await getOrderFilledEvent(
                taker.wallet, node, takerEscrow, manifest.createdBlockNumber,
            );
            if (!event) throw new Error("OrderFilled event not found in escrow scope");
            if (event.event.filled !== true) {
                throw new Error(`OrderFilled.filled = ${event.event.filled}, expected true`);
            }
        });
    });

    describe("void", () => {
        test("creator can void OPEN escrow and recover the funded sell tokens", async () => {
            // Step 1: Fresh tokens + balances so this test is independent of the happy path.
            const { sellToken, buyToken } = await deployDemoTokens(maker);
            await mintPrivate(sellToken, maker.address, maker.address, sellAmount);

            // Step 2: Deploy + fund the escrow.
            const { contract: escrow, creatorRoleSecret } = await deployEscrowContract(
                maker.wallet, maker.address,
                sellToken.address, sellAmount,
                buyToken.address, buyAmount,
            );
            await expectPrivateBalance(maker.wallet, maker.address, sellToken, 0n);

            // Step 3: Maker voids using their role secret; sell-side balance is refunded.
            await voidEscrow(maker.wallet, maker.address, escrow, creatorRoleSecret);

            await expectPhase(escrow, maker.wallet, PHASE.VOID);
            await expectPrivateBalance(maker.wallet, maker.address, sellToken, sellAmount);
        });

        test("void with wrong role secret rejects, OPEN phase preserved", async () => {
            const { sellToken, buyToken } = await deployDemoTokens(maker);
            await mintPrivate(sellToken, maker.address, maker.address, sellAmount);

            const { contract: escrow } = await deployEscrowContract(
                maker.wallet, maker.address,
                sellToken.address, sellAmount,
                buyToken.address, buyAmount,
            );

            await expectRejects(
                voidEscrow(maker.wallet, maker.address, escrow, Fr.random()),
                /invalid role secret/,
            );
            await expectPhase(escrow, maker.wallet, PHASE.OPEN);
        });
    });
});
