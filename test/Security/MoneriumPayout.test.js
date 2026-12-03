// test/Security/MoneriumPayout.test.js
//
// Monerium payouts through EIP-1271 (https://docs.monerium.com/whitelabel#eip-1271).
// The escrow (TokenFactory) is linked to Hesty's Monerium profile. On completeRaise it
// approves a redeem order "Send EUR <amount> to <IBAN> at <time>"; Monerium verifies it via
// isValidSignature(hash, "0x"), burns the EURe from the escrow and pays the developer by SEPA.

const { expect } = require("chai");
const { ethers } = require("hardhat");
const { anyValue } = require("@nomicfoundation/hardhat-chai-matchers/withArgs");
const { deploySystem, kycApprove, closeRaise, ONE_DAY } = require("../Suite/helpers");

const MAGIC   = "0x1626ba7e";
const INVALID = "0xffffffff";
const IBAN    = "PT50000201231234567890154";
const E       = (n) => ethers.parseEther(String(n)); // EURe has 18 decimals

// Mirrors MoneriumOrder.formatTimestamp: "YYYY-MM-DDTHH:MMZ"
function fmtTs(ts) {
  return new Date(Number(ts) * 1000).toISOString().slice(0, 16) + "Z";
}
function fmtAmount(units) {
  const cents = units / 10n ** 16n;
  return `${cents / 100n}.${(cents % 100n).toString().padStart(2, "0")}`;
}

describe("TokenFactory — Monerium payouts (EIP-1271)", function () {
  let ctx, eure, tf, OFFSET; // OFFSET: ORDER_TIME_OFFSET, in seconds

  // Property: 1000 tokens at €100.004 each (sub-cent price to exercise dust), threshold €500
  const PRICE     = E("100.004");
  const THRESHOLD = E(500);

  async function createEureProperty({ iban = IBAN } = {}) {
    await tf.connect(ctx.propOwner).createProperty(
      1000, 1000, 1000 /* 10% owners fee */, PRICE, THRESHOLD,
      eure.target, eure.target, "Lisbon Flat", "LIS", ctx.hestyAC.target
    );
    const id = Number(await tf.propertyCounter()) - 1;
    if (iban) await tf.connect(ctx.owner).setOwnerIban(id, iban);
    const deadline = (await ethers.provider.getBlock("latest")).timestamp + 30 * ONE_DAY;
    await tf.connect(ctx.fundsManager).approveProperty(id, deadline, 1000);
    return id;
  }

  async function invest(investor, id, tokens) {
    await kycApprove(ctx, investor);
    await eure.mint(investor.address, E(1_000_000));
    await eure.connect(investor).approve(tf.target, ethers.MaxUint256);
    await tf.connect(investor).buyTokens(investor.address, id, tokens);
  }

  async function raiseAndComplete(id, tokens = 10) {
    await invest(ctx.investor1, id, tokens);
    await closeRaise(ctx, id);
    return tf.connect(ctx.random).completeRaise(id);
  }

  beforeEach(async function () {
    ctx = await deploySystem();
    tf  = ctx.tokenFactory;
    OFFSET = Number(await tf.ORDER_TIME_OFFSET());
    const MockEURe = await ethers.getContractFactory("MockEURe");
    eure = await MockEURe.deploy();
    await eure.waitForDeployment();
    await tf.connect(ctx.owner).addWhitelistedToken(eure.target);
    await tf.connect(ctx.owner).setMoneriumToken(eure.target, true);
    await kycApprove(ctx, ctx.propOwner);
  });

  // ─── Linking ──────────────────────────────────────────────────────────────

  describe("linking the escrow to Monerium", function () {
    const LINK = "I hereby declare that I am the address owner.";

    it("link message is not approved until an admin approves it", async function () {
      expect(await tf.isValidSignature(ethers.hashMessage(LINK), "0x")).to.equal(INVALID);
    });

    it("admin approves the link message; isValidSignature(hash, '0x') returns the magic value", async function () {
      await expect(tf.connect(ctx.owner).approveMoneriumLink())
        .to.emit(tf, "MoneriumLinkMessageApproved").withArgs(ethers.hashMessage(LINK));
      expect(await tf.isValidSignature(ethers.hashMessage(LINK), "0x")).to.equal(MAGIC);
    });

    it("non-admin cannot approve the link message", async function () {
      await expect(tf.connect(ctx.random).approveMoneriumLink()).to.be.revertedWith("Not Admin Manager");
    });

    it("admin revokes the link message once linked, so nobody else can link the contract", async function () {
      const hash = ethers.hashMessage(LINK);
      await tf.connect(ctx.owner).approveMoneriumLink();
      await expect(tf.connect(ctx.owner).revokeMoneriumLink())
        .to.emit(tf, "MoneriumLinkMessageRevoked").withArgs(hash);
      expect(await tf.isValidSignature(hash, "0x")).to.equal(INVALID);
    });

    it("non-admin cannot revoke the link message", async function () {
      await expect(tf.connect(ctx.random).revokeMoneriumLink()).to.be.revertedWith("Not Admin Manager");
    });

    it("revoking the link does not touch live payout orders", async function () {
      const id = await createEureProperty();
      await raiseAndComplete(id);
      const { hash } = await tf.payoutOrders(id);
      await tf.connect(ctx.owner).approveMoneriumLink();
      await tf.connect(ctx.owner).revokeMoneriumLink();
      expect(await tf.isValidSignature(hash, "0x")).to.equal(MAGIC);
    });

    it("unknown hashes are rejected", async function () {
      expect(await tf.isValidSignature(ethers.hashMessage("Send EUR 1000000.00 to X at Y"), "0x")).to.equal(INVALID);
    });
  });

  // ─── IBAN ─────────────────────────────────────────────────────────────────

  describe("developer IBAN", function () {
    it("rejects malformed IBANs", async function () {
      await tf.connect(ctx.propOwner).createProperty(
        1000, 1000, 1000, PRICE, THRESHOLD, eure.target, eure.target, "X", "X", ctx.hestyAC.target);
      for (const bad of [
        "PT50 0002 0123 1234 5678 9015 4", "pt50000201231234567890154", "PT5", "12AB000201231234567890154",
        "PT50000201231234567890155", // one digit wrong → checksum fails
        "PT50000201231234567809154", // two digits swapped → checksum fails
        "DE89370400440532013001",
      ]) {
        await expect(tf.connect(ctx.owner).setOwnerIban(0, bad)).to.be.revertedWith("Invalid IBAN");
      }
    });

    it("accepts valid IBANs from several countries (mod-97 checksum)", async function () {
      await tf.connect(ctx.propOwner).createProperty(
        1000, 1000, 1000, PRICE, THRESHOLD, eure.target, eure.target, "X", "X", ctx.hestyAC.target);
      for (const ok of [IBAN, "DE89370400440532013000", "GB82WEST12345698765432", "FR1420041010050500013M02606",
                        "ES9121000418450200051332", "NL91ABNA0417164300", "MT84MALT011000012345MTLCAST001S"]) {
        await tf.connect(ctx.owner).setOwnerIban(0, ok);
        expect(await tf.ownerIban(0)).to.equal(ok);
      }
    });

    it("requires a Monerium token as payment token", async function () {
      await tf.connect(ctx.propOwner).createProperty(
        1000, 1000, 1000, 100, 500, ctx.eurc.target, ctx.eurc.target, "X", "X", ctx.hestyAC.target);
      await expect(tf.connect(ctx.owner).setOwnerIban(0, IBAN)).to.be.revertedWith("Not a Monerium token");
    });

    it("Hesty admin cannot change the IBAN after approval", async function () {
      const id = await createEureProperty();
      await expect(tf.connect(ctx.owner).setOwnerIban(id, "DE89370400440532013000"))
        .to.be.revertedWith("Locked after approval");
    });

    it("the developer (ownerExchAddr) can change it after approval", async function () {
      const id = await createEureProperty();
      await tf.connect(ctx.propOwner).setOwnerIban(id, "DE89370400440532013000");
      expect(await tf.ownerIban(id)).to.equal("DE89370400440532013000");
    });

    it("cannot be changed after completion", async function () {
      const id = await createEureProperty();
      await raiseAndComplete(id);
      await expect(tf.connect(ctx.propOwner).setOwnerIban(id, "DE89370400440532013000"))
        .to.be.revertedWith("Already completed");
    });
  });

  // ─── Release ──────────────────────────────────────────────────────────────

  describe("completeRaise with an IBAN", function () {
    it("pays fees on-chain, reserves the owner share and approves exactly one Monerium order", async function () {
      const id = await createEureProperty();
      await invest(ctx.investor1, id, 10);
      await closeRaise(ctx, id);

      const share      = await tf.propertyOwnerShare(id);
      const fees       = (await tf.platformFee(id)) + (await tf.ownersPlatformFee(id));
      const dust       = share % 10n ** 16n;
      const reserved   = share - dust;
      const treasury0  = await eure.balanceOf(ctx.treasury.address);
      const owner0     = await eure.balanceOf(ctx.propOwner.address);

      const tx  = await tf.connect(ctx.random).completeRaise(id);
      const blk = await ethers.provider.getBlock(tx.blockNumber);
      const ts  = BigInt(Math.floor(blk.timestamp / 60) * 60 + OFFSET);
      const message = `Send EUR ${fmtAmount(reserved)} to ${IBAN} at ${fmtTs(ts)}`;
      const hash    = ethers.hashMessage(message);

      await expect(tx).to.emit(tf, "PayoutOrderIssued").withArgs(id, hash, reserved, message);
      await expect(tx).to.emit(tf, "CompleteRaise").withArgs(id);

      // fees to treasury, only sub-cent dust to the developer wallet, rest stays reserved
      expect(await eure.balanceOf(ctx.treasury.address) - treasury0).to.equal(fees);
      expect(await eure.balanceOf(ctx.propOwner.address) - owner0).to.equal(dust);
      expect(dust).to.be.gt(0n); // €100.004 price → sub-cent remainder
      expect(await eure.balanceOf(tf.target)).to.equal(reserved);
      expect(await tf.totalHeld(eure.target)).to.equal(reserved);

      const o = await tf.payoutOrders(id);
      expect(o.amount).to.equal(reserved);
      expect(o.timestamp).to.equal(ts);
      expect(o.hash).to.equal(hash);
      expect(o.settled).to.equal(false);

      expect(await tf.isValidSignature(hash, "0x")).to.equal(MAGIC);
    });

    it("order message format matches Monerium's template", async function () {
      const id = await createEureProperty();
      const tx = await raiseAndComplete(id);
      const ev = (await tx.wait()).logs.map((l) => { try { return tf.interface.parseLog(l); } catch { return null; } })
        .find((e) => e && e.name === "PayoutOrderIssued");
      expect(ev.args.message).to.match(/^Send EUR \d+\.\d{2} to [A-Z]{2}\d{2}[A-Z0-9]+ at \d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z$/);
    });

    it("without an IBAN the share is still transferred on-chain (no order)", async function () {
      const id = await createEureProperty({ iban: "" });
      await invest(ctx.investor1, id, 10);
      await closeRaise(ctx, id);
      const share  = await tf.propertyOwnerShare(id);
      const owner0 = await eure.balanceOf(ctx.propOwner.address);
      await tf.completeRaise(id);
      expect(await eure.balanceOf(ctx.propOwner.address) - owner0).to.equal(share);
      expect((await tf.payoutOrders(id)).hash).to.equal(ethers.ZeroHash);
      expect(await tf.totalHeld(eure.target)).to.equal(0);
    });

    it("refunds still go back to investors' wallets as EURe", async function () {
      const id = await createEureProperty();
      await invest(ctx.investor1, id, 2); // below threshold
      await closeRaise(ctx, id);
      const before = await eure.balanceOf(ctx.investor1.address);
      await tf.recoverFundsInvested(ctx.investor1.address, id);
      expect(await eure.balanceOf(ctx.investor1.address)).to.be.gt(before);
      expect(await tf.totalHeld(eure.target)).to.equal(0);
    });
  });

  // ─── Settle / reissue ─────────────────────────────────────────────────────

  describe("settling and reissuing orders", function () {
    let id, order;

    beforeEach(async function () {
      id = await createEureProperty();
      await raiseAndComplete(id);
      order = await tf.payoutOrders(id);
    });

    it("cannot settle before Monerium burned the EURe", async function () {
      await expect(tf.connect(ctx.fundsManager).settlePayout(id)).to.be.revertedWith("Burn not detected");
    });

    it("after Monerium burns, the order is settled and revoked", async function () {
      await eure.moneriumBurn(tf.target, order.amount); // Monerium executes the order
      await expect(tf.connect(ctx.fundsManager).settlePayout(id))
        .to.emit(tf, "PayoutSettled").withArgs(id, order.hash, order.amount);
      expect((await tf.payoutOrders(id)).settled).to.equal(true);
      expect(await tf.isValidSignature(order.hash, "0x")).to.equal(INVALID);
      expect(await tf.totalHeld(eure.target)).to.equal(0);
      await expect(tf.connect(ctx.fundsManager).settlePayout(id)).to.be.revertedWith("No live order");
    });

    it("only a funds manager can settle or reissue", async function () {
      await expect(tf.connect(ctx.random).settlePayout(id)).to.be.revertedWith("Not Funds Manager");
      await expect(tf.connect(ctx.owner).reissuePayoutOrder(id)).to.be.revertedWith("Not Funds Manager");
    });

    it("cannot reissue before the delay", async function () {
      await expect(tf.connect(ctx.fundsManager).reissuePayoutOrder(id)).to.be.revertedWith("Too early");
    });

    it("reissue replaces the order: same amount/IBAN, new timestamp, old hash revoked", async function () {
      // The order timestamp is OFFSET ahead; reissue opens ORDER_REISSUE_DELAY after it.
      await ethers.provider.send("evm_increaseTime", [OFFSET + ONE_DAY + 600]);
      await ethers.provider.send("evm_mine", []);
      await expect(tf.connect(ctx.fundsManager).reissuePayoutOrder(id))
        .to.emit(tf, "PayoutOrderRevoked").withArgs(id, order.hash);
      const fresh = await tf.payoutOrders(id);
      expect(fresh.amount).to.equal(order.amount);
      expect(fresh.timestamp).to.be.gt(order.timestamp);
      expect(fresh.hash).to.not.equal(order.hash);
      expect(await tf.isValidSignature(order.hash, "0x")).to.equal(INVALID);
      expect(await tf.isValidSignature(fresh.hash, "0x")).to.equal(MAGIC);
    });

    it("cannot reissue while a burn is unsettled (prevents paying twice)", async function () {
      await eure.moneriumBurn(tf.target, order.amount); // old order was executed after all
      // The order timestamp is OFFSET ahead; reissue opens ORDER_REISSUE_DELAY after it.
      await ethers.provider.send("evm_increaseTime", [OFFSET + ONE_DAY + 600]);
      await ethers.provider.send("evm_mine", []);
      await expect(tf.connect(ctx.fundsManager).reissuePayoutOrder(id))
        .to.be.revertedWith("Unsettled burn: settle first");
    });

    it("cannot reissue after settlement", async function () {
      await eure.moneriumBurn(tf.target, order.amount);
      await tf.connect(ctx.fundsManager).settlePayout(id);
      // The order timestamp is OFFSET ahead; reissue opens ORDER_REISSUE_DELAY after it.
      await ethers.provider.send("evm_increaseTime", [OFFSET + ONE_DAY + 600]);
      await ethers.provider.send("evm_mine", []);
      await expect(tf.connect(ctx.fundsManager).reissuePayoutOrder(id)).to.be.revertedWith("No live order");
    });

    it("another property's raise money is never counted as available", async function () {
      // Second property still raising: its funds sit in the same escrow
      const id2 = await createEureProperty();
      await invest(ctx.investor2, id2, 3);
      // A burn of property 1's order is still required to settle it — property 2's money doesn't count
      await expect(tf.connect(ctx.fundsManager).settlePayout(id)).to.be.revertedWith("Burn not detected");
      await eure.moneriumBurn(tf.target, order.amount);
      await tf.connect(ctx.fundsManager).settlePayout(id);
      expect(await eure.balanceOf(tf.target)).to.equal(await tf.totalHeld(eure.target));
    });
  });

  // ─── Escape hatch ─────────────────────────────────────────────────────────

  describe("developer claims a stuck payout on-chain", function () {
    let id, order;
    const expire = async () => {
      await ethers.provider.send("evm_increaseTime", [OFFSET + ONE_DAY + 600]);
      await ethers.provider.send("evm_mine", []);
    };

    beforeEach(async function () {
      id = await createEureProperty();
      await raiseAndComplete(id);
      order = await tf.payoutOrders(id);
    });

    it("after the order expired, the developer receives the reserved EURe and the order is revoked", async function () {
      await expire();
      const owner0 = await eure.balanceOf(ctx.propOwner.address);
      await expect(tf.connect(ctx.propOwner).claimPayoutOnChain(id))
        .to.emit(tf, "PayoutClaimedOnChain").withArgs(id, order.hash, ctx.propOwner.address, order.amount)
        .and.to.emit(tf, "PayoutOrderRevoked").withArgs(id, order.hash);
      expect(await eure.balanceOf(ctx.propOwner.address) - owner0).to.equal(order.amount);
      expect(await tf.isValidSignature(order.hash, "0x")).to.equal(INVALID);
      expect((await tf.payoutOrders(id)).settled).to.equal(true);
      expect(await tf.totalHeld(eure.target)).to.equal(0);
      expect(await eure.balanceOf(tf.target)).to.equal(0);
    });

    it("works when the token is no longer a Monerium token", async function () {
      await tf.connect(ctx.owner).setMoneriumToken(eure.target, false);
      await expire();
      await tf.connect(ctx.propOwner).claimPayoutOnChain(id);
      expect(await tf.totalHeld(eure.target)).to.equal(0);
    });

    it("only the developer (ownerExchAddr) can claim - not Hesty, not anyone else", async function () {
      await expire();
      for (const who of [ctx.owner, ctx.fundsManager, ctx.random]) {
        await expect(tf.connect(who).claimPayoutOnChain(id)).to.be.revertedWith("Not property owner");
      }
    });

    it("cannot claim while the order may still be executed", async function () {
      await expect(tf.connect(ctx.propOwner).claimPayoutOnChain(id)).to.be.revertedWith("Too early");
    });

    it("cannot claim if Monerium already burned (prevents paying twice)", async function () {
      await eure.moneriumBurn(tf.target, order.amount);
      await expire();
      await expect(tf.connect(ctx.propOwner).claimPayoutOnChain(id))
        .to.be.revertedWith("Unsettled burn: settle first");
      await tf.connect(ctx.fundsManager).settlePayout(id);
      await expect(tf.connect(ctx.propOwner).claimPayoutOnChain(id)).to.be.revertedWith("No open order");
    });

    it("after claiming, the order can't be reissued or settled", async function () {
      await expire();
      await tf.connect(ctx.propOwner).claimPayoutOnChain(id);
      await expect(tf.connect(ctx.fundsManager).reissuePayoutOrder(id)).to.be.revertedWith("No live order");
      await expect(tf.connect(ctx.fundsManager).settlePayout(id)).to.be.revertedWith("No live order");
      await expect(tf.connect(ctx.propOwner).claimPayoutOnChain(id)).to.be.revertedWith("No open order");
    });

    it("other properties' escrow is untouched", async function () {
      const id2 = await createEureProperty();
      await invest(ctx.investor2, id2, 3);
      await expire();
      const held2 = await tf.totalHeld(eure.target) - order.amount;
      await tf.connect(ctx.propOwner).claimPayoutOnChain(id);
      expect(await tf.totalHeld(eure.target)).to.equal(held2);
      expect(await eure.balanceOf(tf.target)).to.equal(held2);
    });

    it("properties without an order have nothing to claim", async function () {
      const id2 = await createEureProperty({ iban: "" });
      await expect(tf.connect(ctx.propOwner).claimPayoutOnChain(id2)).to.be.revertedWith("No open order");
    });
  });

  // ─── One live order per token ────────────────────────────────────────────

  describe("one live order per token (queue)", function () {
    let idA, idB, orderA;

    // A completes first (live order); B completes while A is live (queued)
    beforeEach(async function () {
      idA = await createEureProperty();
      idB = await createEureProperty();
      await invest(ctx.investor1, idA, 10);
      await invest(ctx.investor2, idB, 10);
      await closeRaise(ctx, idB); // both raises share the same 30-day deadline window
      await closeRaise(ctx, idA);
      await tf.connect(ctx.random).completeRaise(idA);
      orderA = await tf.payoutOrders(idA);
    });

    it("a second raise completing while an order is live is queued, not approved", async function () {
      const share = await tf.propertyOwnerShare(idB);
      const reserved = share - share % 10n ** 16n;
      await expect(tf.connect(ctx.random).completeRaise(idB))
        .to.emit(tf, "PayoutOrderQueued").withArgs(idB, reserved)
        .and.not.to.emit(tf, "PayoutOrderIssued");
      const b = await tf.payoutOrders(idB);
      expect(b.amount).to.equal(reserved);
      expect(b.hash).to.equal(ethers.ZeroHash);
      expect(await tf.liveOrderOf(eure.target)).to.equal(idA + 1);
      expect(await tf.totalHeld(eure.target)).to.equal(orderA.amount + reserved);
      expect(await eure.balanceOf(tf.target)).to.equal(orderA.amount + reserved);
    });

    it("the queued order can't be issued while another is live", async function () {
      await tf.connect(ctx.random).completeRaise(idB);
      await expect(tf.connect(ctx.random).issueNextPayoutOrder(eure.target)).to.be.revertedWith("Another order is live");
    });

    it("a queued order can't be settled or reissued (it was never approved)", async function () {
      await tf.connect(ctx.random).completeRaise(idB);
      await eure.moneriumBurn(tf.target, orderA.amount); // A executed
      await expect(tf.connect(ctx.fundsManager).settlePayout(idB)).to.be.revertedWith("No live order");
      await expect(tf.connect(ctx.fundsManager).reissuePayoutOrder(idB)).to.be.revertedWith("No live order");
    });

    it("FIX: a burn can only be settled against the live order, so the wrong one can't be settled", async function () {
      await tf.connect(ctx.random).completeRaise(idB);
      await eure.moneriumBurn(tf.target, orderA.amount);
      await tf.connect(ctx.fundsManager).settlePayout(idA);
      expect(await tf.liveOrderOf(eure.target)).to.equal(0);
      expect(await eure.balanceOf(tf.target)).to.equal(await tf.totalHeld(eure.target));
    });

    it("after the live order settles, anyone issues the queued one", async function () {
      await tf.connect(ctx.random).completeRaise(idB);
      await eure.moneriumBurn(tf.target, orderA.amount);
      await tf.connect(ctx.fundsManager).settlePayout(idA);
      await expect(tf.connect(ctx.random).issueNextPayoutOrder(eure.target))
        .to.emit(tf, "PayoutOrderIssued").withArgs(idB, anyValue, anyValue, anyValue);
      const b = await tf.payoutOrders(idB);
      expect(await tf.isValidSignature(b.hash, "0x")).to.equal(MAGIC);
      expect(await tf.liveOrderOf(eure.target)).to.equal(idB + 1);
      await expect(tf.connect(ctx.random).issueNextPayoutOrder(eure.target)).to.be.revertedWith("Another order is live");
    });

    it("after the live order is claimed on-chain, the queued one can be issued", async function () {
      await tf.connect(ctx.random).completeRaise(idB);
      await ethers.provider.send("evm_increaseTime", [OFFSET + ONE_DAY + 600]);
      await ethers.provider.send("evm_mine", []);
      await tf.connect(ctx.propOwner).claimPayoutOnChain(idA);
      expect(await tf.liveOrderOf(eure.target)).to.equal(0);
      await tf.connect(ctx.random).issueNextPayoutOrder(eure.target);
      expect(await tf.liveOrderOf(eure.target)).to.equal(idB + 1);
    });

    it("reissuing keeps the same live order and doesn't free the slot", async function () {
      await tf.connect(ctx.random).completeRaise(idB);
      await ethers.provider.send("evm_increaseTime", [OFFSET + ONE_DAY + 600]);
      await ethers.provider.send("evm_mine", []);
      await tf.connect(ctx.fundsManager).reissuePayoutOrder(idA);
      expect(await tf.liveOrderOf(eure.target)).to.equal(idA + 1);
      await expect(tf.connect(ctx.random).issueNextPayoutOrder(eure.target)).to.be.revertedWith("Another order is live");
    });

    it("the developer can claim a queued order on-chain at once (it was never approved)", async function () {
      await tf.connect(ctx.random).completeRaise(idB);
      const b = await tf.payoutOrders(idB);
      const owner0 = await eure.balanceOf(ctx.propOwner.address);
      await expect(tf.connect(ctx.propOwner).claimPayoutOnChain(idB))
        .to.emit(tf, "PayoutClaimedOnChain").withArgs(idB, ethers.ZeroHash, ctx.propOwner.address, b.amount);
      expect(await eure.balanceOf(ctx.propOwner.address) - owner0).to.equal(b.amount);
      expect(await tf.liveOrderOf(eure.target)).to.equal(idA + 1); // A is still the live order
      // Once A settles, B (claimed while waiting) is skipped: nothing left to issue
      await eure.moneriumBurn(tf.target, orderA.amount);
      await tf.connect(ctx.fundsManager).settlePayout(idA);
      await expect(tf.connect(ctx.random).issueNextPayoutOrder(eure.target)).to.be.revertedWith("Queue empty");
    });

    it("issueNextPayoutOrder reverts when nobody is waiting", async function () {
      await eure.moneriumBurn(tf.target, orderA.amount);
      await tf.connect(ctx.fundsManager).settlePayout(idA);
      await expect(tf.connect(ctx.random).issueNextPayoutOrder(eure.target)).to.be.revertedWith("Queue empty");
    });

    it("orders are issued first-in-first-out", async function () {
      const idC = await createEureProperty();
      await invest(ctx.investor1, idC, 10);
      await closeRaise(ctx, idC);
      await tf.connect(ctx.random).completeRaise(idB); // queued 1st
      await tf.connect(ctx.random).completeRaise(idC); // queued 2nd
      expect(await tf.payoutQueueLength(eure.target)).to.equal(2);

      await eure.moneriumBurn(tf.target, orderA.amount);
      await tf.connect(ctx.fundsManager).settlePayout(idA);
      await tf.connect(ctx.random).issueNextPayoutOrder(eure.target);
      expect(await tf.liveOrderOf(eure.target)).to.equal(idB + 1);

      await eure.moneriumBurn(tf.target, (await tf.payoutOrders(idB)).amount);
      await tf.connect(ctx.fundsManager).settlePayout(idB);
      await tf.connect(ctx.random).issueNextPayoutOrder(eure.target);
      expect(await tf.liveOrderOf(eure.target)).to.equal(idC + 1);
      expect(await tf.payoutQueueLength(eure.target)).to.equal(0);
    });

    it("a raise completing while nothing is live but others wait goes behind them", async function () {
      const idC = await createEureProperty();
      await invest(ctx.investor1, idC, 10);
      await closeRaise(ctx, idC);
      await tf.connect(ctx.random).completeRaise(idB);   // queued behind A
      await eure.moneriumBurn(tf.target, orderA.amount);
      await tf.connect(ctx.fundsManager).settlePayout(idA); // slot free, B still waiting
      await expect(tf.connect(ctx.random).completeRaise(idC)).to.emit(tf, "PayoutOrderQueued");
      await tf.connect(ctx.random).issueNextPayoutOrder(eure.target);
      expect(await tf.liveOrderOf(eure.target)).to.equal(idB + 1);
    });
  });

  // ─── Unblocking a stuck order ─────────────────────────────────────────────

  describe("requeuePayoutOrder (stuck live order)", function () {
    let idA, idB, orderA;
    const expire = async () => {
      await ethers.provider.send("evm_increaseTime", [OFFSET + ONE_DAY + 600]);
      await ethers.provider.send("evm_mine", []);
    };

    // A is live and stuck (Monerium never executes it, developer doesn't claim); B waits
    beforeEach(async function () {
      idA = await createEureProperty();
      idB = await createEureProperty();
      await invest(ctx.investor1, idA, 10);
      await invest(ctx.investor2, idB, 10);
      await closeRaise(ctx, idB);
      await closeRaise(ctx, idA);
      await tf.connect(ctx.random).completeRaise(idA);
      await tf.connect(ctx.random).completeRaise(idB);
      orderA = await tf.payoutOrders(idA);
    });

    it("FIX: frees the slot so the next order can go, and sends the stuck one to the back", async function () {
      await expire();
      await expect(tf.connect(ctx.fundsManager).requeuePayoutOrder(idA))
        .to.emit(tf, "PayoutOrderRevoked").withArgs(idA, orderA.hash)
        .and.to.emit(tf, "PayoutOrderQueued").withArgs(idA, orderA.amount);
      expect(await tf.isValidSignature(orderA.hash, "0x")).to.equal(INVALID);
      expect(await tf.liveOrderOf(eure.target)).to.equal(0);

      const a = await tf.payoutOrders(idA);
      expect(a.amount).to.equal(orderA.amount); // still reserved
      expect(a.hash).to.equal(ethers.ZeroHash);
      expect(a.settled).to.equal(false);
      expect(await tf.totalHeld(eure.target)).to.equal(await eure.balanceOf(tf.target));

      // B goes first, A comes back after it with a fresh order
      await tf.connect(ctx.random).issueNextPayoutOrder(eure.target);
      expect(await tf.liveOrderOf(eure.target)).to.equal(idB + 1);
      await eure.moneriumBurn(tf.target, (await tf.payoutOrders(idB)).amount);
      await tf.connect(ctx.fundsManager).settlePayout(idB);
      await tf.connect(ctx.random).issueNextPayoutOrder(eure.target);
      expect(await tf.liveOrderOf(eure.target)).to.equal(idA + 1);
      const fresh = await tf.payoutOrders(idA);
      expect(fresh.hash).to.not.equal(orderA.hash);
      expect(await tf.isValidSignature(fresh.hash, "0x")).to.equal(MAGIC);
    });

    it("only a funds manager can requeue", async function () {
      await expire();
      for (const who of [ctx.owner, ctx.propOwner, ctx.random]) {
        await expect(tf.connect(who).requeuePayoutOrder(idA)).to.be.revertedWith("Not Funds Manager");
      }
    });

    it("cannot requeue while the order may still be executed", async function () {
      await expect(tf.connect(ctx.fundsManager).requeuePayoutOrder(idA)).to.be.revertedWith("Too early");
    });

    it("cannot requeue an order whose EURe was burned (settle it instead)", async function () {
      await eure.moneriumBurn(tf.target, orderA.amount);
      await expire();
      await expect(tf.connect(ctx.fundsManager).requeuePayoutOrder(idA))
        .to.be.revertedWith("Unsettled burn: settle first");
    });

    it("only live orders can be requeued", async function () {
      await expire();
      await expect(tf.connect(ctx.fundsManager).requeuePayoutOrder(idB)).to.be.revertedWith("No live order");
    });

    it("the developer can still claim a requeued order on-chain at once", async function () {
      await expire();
      await tf.connect(ctx.fundsManager).requeuePayoutOrder(idA);
      const owner0 = await eure.balanceOf(ctx.propOwner.address);
      await tf.connect(ctx.propOwner).claimPayoutOnChain(idA);
      expect(await eure.balanceOf(ctx.propOwner.address) - owner0).to.equal(orderA.amount);
      // B is issued next; A (claimed) is skipped afterwards
      await tf.connect(ctx.random).issueNextPayoutOrder(eure.target);
      expect(await tf.liveOrderOf(eure.target)).to.equal(idB + 1);
      await eure.moneriumBurn(tf.target, (await tf.payoutOrders(idB)).amount);
      await tf.connect(ctx.fundsManager).settlePayout(idB);
      await expect(tf.connect(ctx.random).issueNextPayoutOrder(eure.target)).to.be.revertedWith("Queue empty");
      expect(await tf.totalHeld(eure.target)).to.equal(0);
    });
  });

  describe("timestamp formatting", function () {
    it("formats dates correctly across leap years, month and year ends", async function () {
      const isLeap = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
      let year = new Date((await ethers.provider.getBlock("latest")).timestamp * 1000).getUTCFullYear() + 1;
      while (!isLeap(year)) year++;

      // Each case completes a fresh raise so that its order time (block time rounded down to
      // the minute, plus OFFSET) lands on a day/month/year boundary.
      const cases = [
        [Date.UTC(year,     2, 1, 0, 3), `${year}-03-01T00:03Z`],     // after leap Feb 29
        [Date.UTC(year + 1, 2, 1, 0, 3), `${year + 1}-03-01T00:03Z`], // after non-leap Feb 28
        [Date.UTC(year + 2, 0, 1, 0, 4), `${year + 2}-01-01T00:04Z`], // after Dec 31
      ];
      for (const [orderMs, expected] of cases) {
        const id = await createEureProperty();
        await invest(ctx.investor1, id, 10);
        // 30s into the minute: rounding down to the minute gives exactly orderMs - OFFSET
        await ethers.provider.send("evm_setNextBlockTimestamp", [orderMs / 1000 - OFFSET + 30]);
        const tx = await tf.connect(ctx.random).completeRaise(id); // deadline passed by then
        const ev = (await tx.wait()).logs.map((l) => { try { return tf.interface.parseLog(l); } catch { return null; } })
          .find((e) => e && e.name === "PayoutOrderIssued");
        expect(ev.args.message).to.match(new RegExp(` at ${expected}$`));
        // Execute and settle it so the next case's order is issued, not queued
        await eure.moneriumBurn(tf.target, (await tf.payoutOrders(id)).amount);
        await tf.connect(ctx.fundsManager).settlePayout(id);
      }
    });
  });
});
