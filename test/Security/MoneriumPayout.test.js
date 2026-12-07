// test/Security/MoneriumPayout.test.js
//
// Monerium payouts through EIP-1271 (https://docs.monerium.com/whitelabel#eip-1271).
// The escrow (TokenFactory) is linked to Hesty's Monerium profile. On completeRaise it
// approves a redeem order "Send EUR <amount> to <IBAN> at <time>"; Monerium verifies it via
// isValidSignature(hash, "0x"), burns the EURe from the escrow and pays the developer by SEPA.
//
// The raise stays locked until a funds manager records Monerium's final state (webhook):
//   processed -> fees released to the treasury, raise closed
//   rejected  -> 5-day window for Hesty to resubmit once (same IBAN and amount); otherwise
//                (or if rejected again) Hesty cancels and income token holders are refunded in EURe
//   no final state within 30 days -> Hesty can cancel the same way

const { expect } = require("chai");
const { ethers } = require("hardhat");
const { deploySystem, kycApprove, closeRaise, ONE_DAY } = require("../Suite/helpers");

const MAGIC   = "0x1626ba7e";
const INVALID = "0xffffffff";
const IBAN    = "PT50000201231234567890154";
const IBAN2   = "DE89370400440532013000";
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
  let ctx, eure, tf, OFFSET, WINDOW, TIMEOUT;

  // Property: 1000 tokens at €100.004 each (sub-cent price to exercise dust), threshold €500
  const PRICE     = E("100.004");
  const THRESHOLD = E(500);

  async function createEureProperty({ iban = IBAN } = {}) {
    await tf.connect(ctx.propOwner).createProperty(
      1000, 1000, 1000 /* 10% owners fee */, PRICE, THRESHOLD,
      eure.target, eure.target, "Lisbon Flat", "LIS"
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

  async function increaseTime(s) {
    await ethers.provider.send("evm_increaseTime", [s]);
    await ethers.provider.send("evm_mine", []);
  }

  // What an investor paid for `tokens` (price + 3% platform fee)
  const paidFor = (tokens) => {
    const cost = PRICE * BigInt(tokens);
    return cost + cost * 300n / 10_000n;
  };

  beforeEach(async function () {
    ctx = await deploySystem();
    tf  = ctx.tokenFactory;
    OFFSET  = Number(await tf.ORDER_TIME_OFFSET());
    WINDOW  = Number(await tf.RESUBMIT_WINDOW());
    TIMEOUT = Number(await tf.PAYOUT_TIMEOUT());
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

    it("unknown hashes are rejected", async function () {
      expect(await tf.isValidSignature(ethers.hashMessage("Send EUR 1000000.00 to X at Y"), "0x")).to.equal(INVALID);
    });

    it("REQ3: pausing doesn't switch off the link or a live order's approval", async function () {
      await tf.connect(ctx.owner).approveMoneriumLink();
      const id = await createEureProperty();
      await raiseAndComplete(id);
      const { hash } = await tf.payoutOrders(id);
      await ctx.hestyAC.connect(ctx.pauserManager).pause();
      expect(await tf.isValidSignature(ethers.hashMessage(LINK), "0x")).to.equal(MAGIC);
      expect(await tf.isValidSignature(hash, "0x")).to.equal(MAGIC);
    });

    it("REQ3: there is no function to revoke the link approval", async function () {
      expect(tf.revokeMoneriumLink).to.equal(undefined);
    });
  });

  // ─── IBAN ─────────────────────────────────────────────────────────────────

  describe("developer IBAN", function () {
    it("rejects malformed IBANs", async function () {
      await tf.connect(ctx.propOwner).createProperty(
        1000, 1000, 1000, PRICE, THRESHOLD, eure.target, eure.target, "X", "X");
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
        1000, 1000, 1000, PRICE, THRESHOLD, eure.target, eure.target, "X", "X");
      for (const ok of [IBAN, IBAN2, "GB82WEST12345698765432", "FR1420041010050500013M02606",
                        "ES9121000418450200051332", "NL91ABNA0417164300", "MT84MALT011000012345MTLCAST001S"]) {
        await tf.connect(ctx.owner).setOwnerIban(0, ok);
        expect(await tf.ownerIban(0)).to.equal(ok);
      }
    });

    it("requires a Monerium token as payment token", async function () {
      await tf.connect(ctx.propOwner).createProperty(
        1000, 1000, 1000, 100, 500, ctx.eurc.target, ctx.eurc.target, "X", "X");
      await expect(tf.connect(ctx.owner).setOwnerIban(0, IBAN)).to.be.revertedWith("Not a Monerium token");
    });

    it("Hesty admin cannot change the IBAN after approval", async function () {
      const id = await createEureProperty();
      await expect(tf.connect(ctx.owner).setOwnerIban(id, IBAN2)).to.be.revertedWith("Locked after approval");
    });

    it("the developer (ownerExchAddr) can set it before approval", async function () {
      await tf.connect(ctx.propOwner).createProperty(
        1000, 1000, 1000, PRICE, THRESHOLD, eure.target, eure.target, "X", "X");
      await tf.connect(ctx.propOwner).setOwnerIban(0, IBAN2);
      expect(await tf.ownerIban(0)).to.equal(IBAN2);
    });

    it("nobody else can set it, even before approval", async function () {
      await tf.connect(ctx.propOwner).createProperty(
        1000, 1000, 1000, PRICE, THRESHOLD, eure.target, eure.target, "X", "X");
      await expect(tf.connect(ctx.random).setOwnerIban(0, IBAN2)).to.be.reverted;
    });

    it("fixed at approval for everyone: the developer can't change it either", async function () {
      const id = await createEureProperty();
      await expect(tf.connect(ctx.propOwner).setOwnerIban(id, IBAN2)).to.be.revertedWith("Locked after approval");
      await expect(tf.connect(ctx.propOwner).setOwnerIban(id, "")).to.be.revertedWith("Locked after approval");
    });

    it("can't be changed after completion", async function () {
      const id = await createEureProperty();
      await raiseAndComplete(id);
      await expect(tf.connect(ctx.propOwner).setOwnerIban(id, IBAN2)).to.be.revertedWith("Locked after approval");
      await expect(tf.connect(ctx.owner).setOwnerIban(id, IBAN2)).to.be.revertedWith("Locked after approval");
    });
  });

  // ─── Completion ───────────────────────────────────────────────────────────

  describe("completeRaise with an IBAN", function () {
    it("keeps everything in escrow (fees too) and approves exactly one Monerium order", async function () {
      const id = await createEureProperty();
      await invest(ctx.investor1, id, 10);
      await closeRaise(ctx, id);

      const share     = await tf.propertyOwnerShare(id);
      const reserved  = share - share % 10n ** 16n;
      const treasury0 = await eure.balanceOf(ctx.treasury.address);
      const owner0    = await eure.balanceOf(ctx.propOwner.address);

      const tx  = await tf.connect(ctx.random).completeRaise(id);
      const blk = await ethers.provider.getBlock(tx.blockNumber);
      const ts  = BigInt(Math.floor(blk.timestamp / 60) * 60 + OFFSET);
      const message = `Send EUR ${fmtAmount(reserved)} to ${IBAN} at ${fmtTs(ts)}`;
      const hash    = ethers.hashMessage(message);

      await expect(tx).to.emit(tf, "PayoutOrderIssued").withArgs(id, hash, reserved, message);
      await expect(tx).to.emit(tf, "CompleteRaise").withArgs(id);

      // Nothing leaves before Monerium's final state: no fees, no dust
      expect(await eure.balanceOf(ctx.treasury.address)).to.equal(treasury0);
      expect(await eure.balanceOf(ctx.propOwner.address)).to.equal(owner0);
      expect(await eure.balanceOf(tf.target)).to.equal(paidFor(10));
      expect(await tf.totalHeld(eure.target)).to.equal(paidFor(10));
      expect(await tf.platformFee(id)).to.be.gt(0);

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

    it("without an IBAN, fees and share are paid on-chain at once (no order)", async function () {
      const id = await createEureProperty({ iban: "" });
      await invest(ctx.investor1, id, 10);
      await closeRaise(ctx, id);
      const share = await tf.propertyOwnerShare(id);
      const fees  = (await tf.platformFee(id)) + (await tf.ownersPlatformFee(id));
      const owner0 = await eure.balanceOf(ctx.propOwner.address);
      const treasury0 = await eure.balanceOf(ctx.treasury.address);
      await tf.completeRaise(id);
      expect(await eure.balanceOf(ctx.propOwner.address) - owner0).to.equal(share);
      expect(await eure.balanceOf(ctx.treasury.address) - treasury0).to.equal(fees);
      expect((await tf.payoutOrders(id)).hash).to.equal(ethers.ZeroHash);
      expect(await tf.totalHeld(eure.target)).to.equal(0);
    });

    it("refunds below threshold still go back to investors' wallets as EURe", async function () {
      const id = await createEureProperty();
      await invest(ctx.investor1, id, 2);
      await closeRaise(ctx, id);
      const before = await eure.balanceOf(ctx.investor1.address);
      await tf.recoverFundsInvested(ctx.investor1.address, id);
      expect(await eure.balanceOf(ctx.investor1.address)).to.be.gt(before);
      expect(await tf.totalHeld(eure.target)).to.equal(0);
    });
  });

  // ─── REQ1: locked until the final state ───────────────────────────────────

  describe("REQ1: no cancellation or refund before Monerium's final state", function () {
    let id;
    beforeEach(async function () {
      id = await createEureProperty();
      await raiseAndComplete(id);
    });

    it("while the order is pending nothing can cancel or refund the raise", async function () {
      await increaseTime(TIMEOUT - ONE_DAY);
      await expect(tf.connect(ctx.owner).cancelProperty(id)).to.be.revertedWith("Already completed");
      await expect(tf.recoverFundsInvested(ctx.investor1.address, id)).to.be.revertedWith("Time not valid");
      await expect(tf.connect(ctx.owner).cancelFailedPayout(id)).to.be.revertedWith("Not cancellable");
      await expect(tf.connect(ctx.investor1).claimRefund(id, 0)).to.be.revertedWith("Nothing to refund");
    });

    it("REQ2: no time-based reissue, requeue or on-chain claim exists anymore", async function () {
      for (const fn of ["reissuePayoutOrder", "requeuePayoutOrder", "expirePayoutOrder", "reopenPayout"]) {
        expect(tf[fn], fn).to.equal(undefined);
      }
    });
  });

  // ─── Processed ────────────────────────────────────────────────────────────

  describe("confirmPayoutProcessed", function () {
    let id, order;
    beforeEach(async function () {
      id = await createEureProperty();
      await raiseAndComplete(id);
      order = await tf.payoutOrders(id);
    });

    it("cannot be confirmed before Monerium burned the EURe", async function () {
      await expect(tf.connect(ctx.fundsManager).confirmPayoutProcessed(id)).to.be.revertedWith("Burn not detected");
    });

    it("after the burn: closes the order and only now releases fees (treasury) and dust (developer)", async function () {
      const fees = (await tf.platformFee(id)) + (await tf.ownersPlatformFee(id));
      const dust = (await tf.propertyOwnerShare(id)) - order.amount;
      const treasury0 = await eure.balanceOf(ctx.treasury.address);
      const owner0    = await eure.balanceOf(ctx.propOwner.address);

      await eure.moneriumBurn(tf.target, order.amount); // Monerium executes the order
      await expect(tf.connect(ctx.fundsManager).confirmPayoutProcessed(id))
        .to.emit(tf, "PayoutSettled").withArgs(id, order.hash, order.amount);

      expect(await eure.balanceOf(ctx.treasury.address) - treasury0).to.equal(fees);
      expect(await eure.balanceOf(ctx.propOwner.address) - owner0).to.equal(dust);
      expect(dust).to.be.gt(0n);
      expect(await eure.balanceOf(tf.target)).to.equal(0);
      expect(await tf.totalHeld(eure.target)).to.equal(0);
      expect((await tf.payoutOrders(id)).settled).to.equal(true);
      expect(await tf.isValidSignature(order.hash, "0x")).to.equal(INVALID);
      expect(await tf.liveOrderOf(eure.target)).to.equal(0);
      await expect(tf.connect(ctx.fundsManager).confirmPayoutProcessed(id)).to.be.revertedWith("No live order");
      await expect(tf.connect(ctx.owner).cancelFailedPayout(id)).to.be.revertedWith("No live order");
    });

    it("only a funds manager can record Monerium's final state", async function () {
      for (const who of [ctx.owner, ctx.propOwner, ctx.random]) {
        await expect(tf.connect(who).confirmPayoutProcessed(id)).to.be.revertedWith("Not Funds Manager");
        await expect(tf.connect(who).confirmPayoutRejected(id)).to.be.revertedWith("Not Funds Manager");
      }
    });

    it("another property's raise money is never counted as a burn", async function () {
      const id2 = await createEureProperty();
      await invest(ctx.investor2, id2, 3);
      await expect(tf.connect(ctx.fundsManager).confirmPayoutProcessed(id)).to.be.revertedWith("Burn not detected");
      await eure.moneriumBurn(tf.target, order.amount);
      await tf.connect(ctx.fundsManager).confirmPayoutProcessed(id);
      expect(await eure.balanceOf(tf.target)).to.equal(await tf.totalHeld(eure.target));
    });

    it("FIX: EURe sent directly to the contract (before or after the burn) can't block confirmation", async function () {
      await eure.mint(tf.target, 1n); // donation before the burn
      await eure.moneriumBurn(tf.target, order.amount);
      await eure.mint(tf.target, E(1)); // donation after the burn
      await expect(tf.connect(ctx.fundsManager).confirmPayoutProcessed(id)).to.emit(tf, "PayoutSettled");
      expect(await tf.totalHeld(eure.target)).to.equal(0);
      expect(await tf.liveOrderOf(eure.target)).to.equal(0);
    });

    it("FIX: a donation still doesn't count as a burn while the order wasn't executed", async function () {
      await eure.mint(tf.target, E(1));
      await expect(tf.connect(ctx.fundsManager).confirmPayoutProcessed(id)).to.be.revertedWith("Burn not detected");
    });

    it("FIX: a donation can't block cancellation or resubmission after a rejection", async function () {
      await tf.connect(ctx.fundsManager).confirmPayoutRejected(id);
      await eure.mint(tf.target, 1n);
      await tf.connect(ctx.owner).resubmitPayout(id);
      await tf.connect(ctx.fundsManager).confirmPayoutRejected(id);
      await eure.mint(tf.target, 1n);
      await increaseTime(WINDOW + 60);
      await expect(tf.connect(ctx.owner).cancelFailedPayout(id)).to.emit(tf, "PayoutCancelled");
    });

    it("the next order still detects its own burn after a donation", async function () {
      await eure.mint(tf.target, E(1));
      await eure.moneriumBurn(tf.target, order.amount);
      await tf.connect(ctx.fundsManager).confirmPayoutProcessed(id);
      const id2 = await createEureProperty();
      await invest(ctx.investor2, id2, 10);
      await closeRaise(ctx, id2);
      await tf.connect(ctx.random).completeRaise(id2);
      await expect(tf.connect(ctx.fundsManager).confirmPayoutProcessed(id2)).to.be.revertedWith("Burn not detected");
      await eure.moneriumBurn(tf.target, (await tf.payoutOrders(id2)).amount);
      await expect(tf.connect(ctx.fundsManager).confirmPayoutProcessed(id2)).to.emit(tf, "PayoutSettled");
    });
  });

  // ─── Rejected ─────────────────────────────────────────────────────────────

  describe("confirmPayoutRejected and resubmitPayout", function () {
    let id, order;
    beforeEach(async function () {
      id = await createEureProperty();
      await raiseAndComplete(id);
      order = await tf.payoutOrders(id);
    });

    it("revokes the approval but keeps the live slot", async function () {
      await expect(tf.connect(ctx.fundsManager).confirmPayoutRejected(id))
        .to.emit(tf, "PayoutRejected").withArgs(id, order.hash);
      expect(await tf.isValidSignature(order.hash, "0x")).to.equal(INVALID);
      expect(await tf.liveOrderOf(eure.target)).to.equal(id + 1);
      expect((await tf.payoutOrders(id)).rejectedAt).to.be.gt(0);
      await expect(tf.connect(ctx.fundsManager).confirmPayoutRejected(id)).to.be.revertedWith("No live order");
    });

    it("REQ2: a new order only after a recorded rejection", async function () {
      await expect(tf.connect(ctx.owner).resubmitPayout(id)).to.be.revertedWith("Not resubmittable");
    });

    it("Hesty resubmits within the window: new order, same IBAN, same amount, new date", async function () {
      await tf.connect(ctx.fundsManager).confirmPayoutRejected(id);
      const tx = await tf.connect(ctx.owner).resubmitPayout(id);
      const fresh = await tf.payoutOrders(id);
      const message = `Send EUR ${fmtAmount(order.amount)} to ${IBAN} at ${fmtTs(fresh.timestamp)}`;
      await expect(tx).to.emit(tf, "PayoutOrderIssued").withArgs(id, ethers.hashMessage(message), order.amount, message);
      expect(fresh.amount).to.equal(order.amount);
      expect(fresh.timestamp).to.be.gt(order.timestamp);
      expect(fresh.hash).to.not.equal(order.hash);
      expect(fresh.rejectedAt).to.equal(0);
      expect(fresh.resubmitted).to.equal(true);
      expect(await tf.ownerIban(id)).to.equal(IBAN);
      expect(await tf.isValidSignature(fresh.hash, "0x")).to.equal(MAGIC);
      expect(await tf.isValidSignature(order.hash, "0x")).to.equal(INVALID);
    });

    it("only a Hesty admin, and only once", async function () {
      await tf.connect(ctx.fundsManager).confirmPayoutRejected(id);
      for (const who of [ctx.propOwner, ctx.fundsManager, ctx.random]) {
        await expect(tf.connect(who).resubmitPayout(id)).to.be.revertedWith("Not Admin Manager");
      }
      await tf.connect(ctx.owner).resubmitPayout(id);
      await expect(tf.connect(ctx.owner).resubmitPayout(id)).to.be.revertedWith("Not resubmittable"); // still live
      await tf.connect(ctx.fundsManager).confirmPayoutRejected(id); // rejected again
      await expect(tf.connect(ctx.owner).resubmitPayout(id)).to.be.revertedWith("Not resubmittable");
    });

    it("the window closes after RESUBMIT_WINDOW", async function () {
      await tf.connect(ctx.fundsManager).confirmPayoutRejected(id);
      await increaseTime(WINDOW + 60);
      await expect(tf.connect(ctx.owner).resubmitPayout(id)).to.be.revertedWith("Window closed");
    });

    it("the developer can't change the IBAN to redirect a resubmission", async function () {
      await tf.connect(ctx.fundsManager).confirmPayoutRejected(id);
      await expect(tf.connect(ctx.propOwner).setOwnerIban(id, IBAN2)).to.be.revertedWith("Locked after approval");
      expect(tf.correctPayoutIban).to.equal(undefined);
    });

    it("REQ4: EURe burned before a rejection and minted back stays with this property, nobody picks", async function () {
      const held = await tf.totalHeld(eure.target);
      await eure.moneriumBurn(tf.target, order.amount); // burned...
      await tf.connect(ctx.fundsManager).confirmPayoutRejected(id); // ...then rejected
      await expect(tf.connect(ctx.owner).resubmitPayout(id)).to.be.revertedWith("Unsettled burn");
      await increaseTime(WINDOW + 60);
      await expect(tf.connect(ctx.owner).cancelFailedPayout(id)).to.be.revertedWith("Unsettled burn");
      await eure.mint(tf.target, order.amount); // Monerium mints it back
      expect(await tf.totalHeld(eure.target)).to.equal(held); // reservation never moved
      await tf.connect(ctx.owner).cancelFailedPayout(id);
      expect(await tf.refundPool(id)).to.equal(paidFor(10));
    });

    it("a wrong rejection report can be corrected to processed if the burn shows up", async function () {
      await tf.connect(ctx.fundsManager).confirmPayoutRejected(id);
      await eure.moneriumBurn(tf.target, order.amount);
      await expect(tf.connect(ctx.fundsManager).confirmPayoutProcessed(id)).to.emit(tf, "PayoutSettled");
    });
  });

  // ─── On-chain withdrawal by the developer ─────────────────────────────────

  describe("claimPayoutOnChain (developer withdraws a rejected payout on-chain)", function () {
    let id, order;
    beforeEach(async function () {
      id = await createEureProperty();
      await raiseAndComplete(id);
      order = await tf.payoutOrders(id);
    });

    it("not possible while the order is live (Monerium may still pay it)", async function () {
      await expect(tf.connect(ctx.propOwner).claimPayoutOnChain(id)).to.be.revertedWith("Not claimable");
      await increaseTime(TIMEOUT + 60); // not even after the timeout without a final state
      await expect(tf.connect(ctx.propOwner).claimPayoutOnChain(id)).to.be.revertedWith("Not claimable");
    });

    it("after a rejection: the whole share to the developer, fees to the treasury, slot freed", async function () {
      await tf.connect(ctx.fundsManager).confirmPayoutRejected(id);
      const share = await tf.propertyOwnerShare(id);
      const fees  = (await tf.platformFee(id)) + (await tf.ownersPlatformFee(id));
      const dev0 = await eure.balanceOf(ctx.propOwner.address);
      const tre0 = await eure.balanceOf(ctx.treasury.address);
      await expect(tf.connect(ctx.propOwner).claimPayoutOnChain(id))
        .to.emit(tf, "PayoutClaimedOnChain").withArgs(id, ctx.propOwner.address, share);
      expect(await eure.balanceOf(ctx.propOwner.address) - dev0).to.equal(share);
      expect(await eure.balanceOf(ctx.treasury.address) - tre0).to.equal(fees);
      expect(await tf.totalHeld(eure.target)).to.equal(0);
      expect(await eure.balanceOf(tf.target)).to.equal(0);
      expect(await tf.liveOrderOf(eure.target)).to.equal(0);
      expect((await tf.payoutOrders(id)).settled).to.equal(true);
      // Closed: nothing else can happen to it
      await expect(tf.connect(ctx.propOwner).claimPayoutOnChain(id)).to.be.revertedWith("Not claimable");
      await expect(tf.connect(ctx.owner).resubmitPayout(id)).to.be.revertedWith("Not resubmittable");
      await expect(tf.connect(ctx.owner).cancelFailedPayout(id)).to.be.revertedWith("No live order");
      await expect(tf.connect(ctx.fundsManager).confirmPayoutProcessed(id)).to.be.revertedWith("No live order");
      await expect(tf.connect(ctx.investor1).claimRefund(id, 0)).to.be.revertedWith("Nothing to refund");
    });

    it("only the developer's receiver address, nobody else (Hesty included)", async function () {
      await tf.connect(ctx.fundsManager).confirmPayoutRejected(id);
      for (const who of [ctx.owner, ctx.fundsManager, ctx.investor1, ctx.random]) {
        await expect(tf.connect(who).claimPayoutOnChain(id)).to.be.revertedWith("Not property owner");
      }
    });

    it("the receiver address is fixed since completion: it can't be redirected after a rejection", async function () {
      await tf.connect(ctx.fundsManager).confirmPayoutRejected(id);
      await expect(tf.connect(ctx.propOwner).setNewPropertyOwnerReceiverAddress(id, ctx.random.address))
        .to.be.revertedWith("Already completed");
    });

    it("only within the window after the rejection; after it Hesty can cancel instead", async function () {
      await tf.connect(ctx.fundsManager).confirmPayoutRejected(id);
      await expect(tf.connect(ctx.owner).cancelFailedPayout(id)).to.be.revertedWith("Not cancellable");
      await increaseTime(WINDOW + 60);
      await expect(tf.connect(ctx.propOwner).claimPayoutOnChain(id)).to.be.revertedWith("Window closed");
      await tf.connect(ctx.owner).cancelFailedPayout(id);
    });

    it("not while EURe burned for the rejected order is still out (no double payment)", async function () {
      await eure.moneriumBurn(tf.target, order.amount);
      await tf.connect(ctx.fundsManager).confirmPayoutRejected(id);
      await expect(tf.connect(ctx.propOwner).claimPayoutOnChain(id)).to.be.revertedWith("Unsettled burn");
      await eure.mint(tf.target, order.amount);
      await tf.connect(ctx.propOwner).claimPayoutOnChain(id);
    });

    it("also after a resubmitted order is rejected, within the new window", async function () {
      await tf.connect(ctx.fundsManager).confirmPayoutRejected(id);
      await tf.connect(ctx.owner).resubmitPayout(id);
      await expect(tf.connect(ctx.propOwner).claimPayoutOnChain(id)).to.be.revertedWith("Not claimable"); // live again
      await tf.connect(ctx.fundsManager).confirmPayoutRejected(id);
      await tf.connect(ctx.propOwner).claimPayoutOnChain(id);
    });

    it("frees the slot for the next property in the queue", async function () {
      const id2 = await createEureProperty();
      await invest(ctx.investor2, id2, 10);
      await closeRaise(ctx, id2);
      await tf.connect(ctx.random).completeRaise(id2);
      await tf.connect(ctx.fundsManager).confirmPayoutRejected(id);
      await tf.connect(ctx.propOwner).claimPayoutOnChain(id);
      await tf.connect(ctx.random).issueNextPayoutOrder(eure.target);
      expect(await tf.liveOrderOf(eure.target)).to.equal(id2 + 1);
      expect(await tf.totalHeld(eure.target)).to.equal(await eure.balanceOf(tf.target));
    });

    it("blocked while paused", async function () {
      await tf.connect(ctx.fundsManager).confirmPayoutRejected(id);
      await ctx.hestyAC.connect(ctx.pauserManager).pause();
      await expect(tf.connect(ctx.propOwner).claimPayoutOnChain(id)).to.be.revertedWith("All Hesty Paused");
    });
  });

  // ─── Cancel and refund ────────────────────────────────────────────────────

  describe("cancelFailedPayout and claimRefund", function () {
    let id;

    async function completeWith(buyers) {
      id = await createEureProperty();
      for (const [who, n] of buyers) await invest(who, id, n);
      await closeRaise(ctx, id);
      await tf.connect(ctx.random).completeRaise(id);
    }

    async function rejectAndWait() {
      await tf.connect(ctx.fundsManager).confirmPayoutRejected(id);
      await increaseTime(WINDOW + 60);
    }

    it("not cancellable during the resubmit window, only by an admin after it", async function () {
      await completeWith([[ctx.investor1, 10]]);
      await tf.connect(ctx.fundsManager).confirmPayoutRejected(id);
      await expect(tf.connect(ctx.owner).cancelFailedPayout(id)).to.be.revertedWith("Not cancellable");
      await increaseTime(WINDOW + 60);
      for (const who of [ctx.fundsManager, ctx.propOwner, ctx.random]) {
        await expect(tf.connect(who).cancelFailedPayout(id)).to.be.revertedWith("Not Admin Manager");
      }
      await expect(tf.connect(ctx.owner).cancelFailedPayout(id)).to.emit(tf, "PayoutCancelled").withArgs(id, paidFor(10));
    });

    it("when the resubmitted order is rejected too, cancel waits for a new window (developer's chance to claim)", async function () {
      await completeWith([[ctx.investor1, 10]]);
      await tf.connect(ctx.fundsManager).confirmPayoutRejected(id);
      await tf.connect(ctx.owner).resubmitPayout(id);
      await tf.connect(ctx.fundsManager).confirmPayoutRejected(id);
      await expect(tf.connect(ctx.owner).cancelFailedPayout(id)).to.be.revertedWith("Not cancellable");
      await increaseTime(WINDOW + 60);
      await tf.connect(ctx.owner).cancelFailedPayout(id);
    });

    it("cancellable if Monerium gives no final state within PAYOUT_TIMEOUT, unless it burned", async function () {
      await completeWith([[ctx.investor1, 10]]);
      await increaseTime(TIMEOUT - ONE_DAY);
      await expect(tf.connect(ctx.owner).cancelFailedPayout(id)).to.be.revertedWith("Not cancellable");
      await increaseTime(ONE_DAY + 60);
      const { amount } = await tf.payoutOrders(id);
      await eure.moneriumBurn(tf.target, amount);
      await expect(tf.connect(ctx.owner).cancelFailedPayout(id)).to.be.revertedWith("Unsettled burn");
      await eure.mint(tf.target, amount);
      await tf.connect(ctx.owner).cancelFailedPayout(id);
    });

    it("investors get back everything they paid, fees included; nothing went to the treasury", async function () {
      await completeWith([[ctx.investor1, 10], [ctx.investor2, 5]]);
      const treasury0 = await eure.balanceOf(ctx.treasury.address);
      await rejectAndWait();
      await tf.connect(ctx.owner).cancelFailedPayout(id);

      const b1 = await eure.balanceOf(ctx.investor1.address);
      await expect(tf.connect(ctx.investor1).claimRefund(id, 0))
        .to.emit(tf, "Refund").withArgs(ctx.investor1.address, id, 10, paidFor(10));
      expect(await eure.balanceOf(ctx.investor1.address) - b1).to.equal(paidFor(10));

      // investor2 already took its tokens: returns them for the refund
      await tf.getInvestmentTokens(ctx.investor2.address, id);
      await kycApprove(ctx, { address: tf.target }); // PropertyToken: receiver must be KYC'd
      const pt = await ethers.getContractAt("PropertyToken", (await tf.property(id)).asset);
      await pt.connect(ctx.investor2).approve(tf.target, E(5));
      const b2 = await eure.balanceOf(ctx.investor2.address);
      await tf.connect(ctx.investor2).claimRefund(id, 5);
      expect(await eure.balanceOf(ctx.investor2.address) - b2).to.equal(paidFor(5));
      expect(await pt.balanceOf(ctx.investor2.address)).to.equal(0);

      expect(await eure.balanceOf(ctx.treasury.address)).to.equal(treasury0);
      expect(await tf.totalHeld(eure.target)).to.equal(0);
      expect(await eure.balanceOf(tf.target)).to.equal(0);
      await expect(tf.connect(ctx.investor1).claimRefund(id, 0)).to.be.revertedWith("Nothing to refund");
    });

    it("refunds follow the token: a buyer on the secondary market gets it, not the seller", async function () {
      await completeWith([[ctx.investor1, 10]]);
      await tf.getInvestmentTokens(ctx.investor1.address, id);
      const pt = await ethers.getContractAt("PropertyToken", (await tf.property(id)).asset);
      await kycApprove(ctx, ctx.random);
      await pt.connect(ctx.investor1).transfer(ctx.random.address, E(4));
      await rejectAndWait();
      await tf.connect(ctx.owner).cancelFailedPayout(id);
      await kycApprove(ctx, { address: tf.target });
      await pt.connect(ctx.random).approve(tf.target, E(4));
      const b = await eure.balanceOf(ctx.random.address);
      await tf.connect(ctx.random).claimRefund(id, 4);
      expect(await eure.balanceOf(ctx.random.address) - b).to.equal(paidFor(4));
    });

    it("off-chain allocations: Hesty deposits their share on cancel, every token refunded the same", async function () {
      id = await createEureProperty();
      await invest(ctx.investor1, id, 10);
      await kycApprove(ctx, ctx.random);
      await tf.connect(ctx.fundsManager).adminBuyTokens(id, ctx.random.address, 5); // paid off-chain
      await closeRaise(ctx, id);
      await tf.connect(ctx.random).completeRaise(id);
      await rejectAndWait();

      await expect(tf.connect(ctx.owner).cancelFailedPayout(id)).to.be.reverted; // no deposit approved
      const topUp = paidFor(5); // same value per token as on-chain buyers
      await eure.mint(ctx.owner.address, topUp);
      await eure.connect(ctx.owner).approve(tf.target, topUp);
      await tf.connect(ctx.owner).cancelFailedPayout(id);
      expect(await tf.refundPool(id)).to.equal(paidFor(15));

      const b1 = await eure.balanceOf(ctx.investor1.address);
      await tf.connect(ctx.investor1).claimRefund(id, 0);
      expect(await eure.balanceOf(ctx.investor1.address) - b1).to.equal(paidFor(10));
      const br = await eure.balanceOf(ctx.random.address);
      await tf.connect(ctx.random).claimRefund(id, 0);
      expect(await eure.balanceOf(ctx.random.address) - br).to.equal(paidFor(5));
      expect(await tf.totalHeld(eure.target)).to.equal(await eure.balanceOf(tf.target));
    });

    it("cancelling frees the slot for the next property in the queue", async function () {
      await completeWith([[ctx.investor1, 10]]);
      const id2 = await createEureProperty();
      await invest(ctx.investor2, id2, 10);
      await closeRaise(ctx, id2);
      await tf.connect(ctx.random).completeRaise(id2); // queued
      await rejectAndWait();
      await tf.connect(ctx.owner).cancelFailedPayout(id);
      await tf.connect(ctx.random).issueNextPayoutOrder(eure.target);
      expect(await tf.liveOrderOf(eure.target)).to.equal(id2 + 1);
    });
  });

  // ─── One live order per token ────────────────────────────────────────────

  describe("one live order per token (queue)", function () {
    let idA, idB, orderA;

    beforeEach(async function () {
      idA = await createEureProperty();
      idB = await createEureProperty();
      await invest(ctx.investor1, idA, 10);
      await invest(ctx.investor2, idB, 10);
      await closeRaise(ctx, idB);
      await closeRaise(ctx, idA);
      await tf.connect(ctx.random).completeRaise(idA);
      orderA = await tf.payoutOrders(idA);
    });

    const processA = async () => {
      await eure.moneriumBurn(tf.target, orderA.amount);
      await tf.connect(ctx.fundsManager).confirmPayoutProcessed(idA);
    };

    it("a second raise completing while an order is live is queued, not approved", async function () {
      const share = await tf.propertyOwnerShare(idB);
      const reserved = share - share % 10n ** 16n;
      await expect(tf.connect(ctx.random).completeRaise(idB))
        .to.emit(tf, "PayoutOrderQueued").withArgs(idB, reserved)
        .and.not.to.emit(tf, "PayoutOrderIssued");
      expect((await tf.payoutOrders(idB)).hash).to.equal(ethers.ZeroHash);
      expect(await tf.liveOrderOf(eure.target)).to.equal(idA + 1);
      expect(await tf.totalHeld(eure.target)).to.equal(await eure.balanceOf(tf.target));
    });

    it("a queued order can't be issued, confirmed or rejected while another is live", async function () {
      await tf.connect(ctx.random).completeRaise(idB);
      await expect(tf.connect(ctx.random).issueNextPayoutOrder(eure.target)).to.be.revertedWith("Another order is live");
      await eure.moneriumBurn(tf.target, orderA.amount);
      await expect(tf.connect(ctx.fundsManager).confirmPayoutProcessed(idB)).to.be.revertedWith("No live order");
      await expect(tf.connect(ctx.fundsManager).confirmPayoutRejected(idB)).to.be.revertedWith("No live order");
    });

    it("after the live order is processed, anyone issues the next one", async function () {
      await tf.connect(ctx.random).completeRaise(idB);
      await processA();
      await expect(tf.connect(ctx.random).issueNextPayoutOrder(eure.target)).to.emit(tf, "PayoutOrderIssued");
      expect(await tf.liveOrderOf(eure.target)).to.equal(idB + 1);
      await expect(tf.connect(ctx.random).issueNextPayoutOrder(eure.target)).to.be.revertedWith("Another order is live");
    });

    it("a rejected order keeps blocking the queue until it's resolved", async function () {
      await tf.connect(ctx.random).completeRaise(idB);
      await tf.connect(ctx.fundsManager).confirmPayoutRejected(idA);
      await expect(tf.connect(ctx.random).issueNextPayoutOrder(eure.target)).to.be.revertedWith("Another order is live");
    });

    it("issueNextPayoutOrder reverts when nobody is waiting", async function () {
      await processA();
      await expect(tf.connect(ctx.random).issueNextPayoutOrder(eure.target)).to.be.revertedWith("Queue empty");
    });

    it("orders are issued first-in-first-out, and new raises go behind anyone waiting", async function () {
      const idC = await createEureProperty();
      await invest(ctx.investor1, idC, 10);
      await closeRaise(ctx, idC);
      await tf.connect(ctx.random).completeRaise(idB);
      await processA(); // slot free, B still waiting
      await expect(tf.connect(ctx.random).completeRaise(idC)).to.emit(tf, "PayoutOrderQueued");
      expect(await tf.payoutQueueLength(eure.target)).to.equal(2);
      await tf.connect(ctx.random).issueNextPayoutOrder(eure.target);
      expect(await tf.liveOrderOf(eure.target)).to.equal(idB + 1);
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
        // Execute and confirm it so the next case's order is issued, not queued
        await eure.moneriumBurn(tf.target, (await tf.payoutOrders(id)).amount);
        await tf.connect(ctx.fundsManager).confirmPayoutProcessed(id);
      }
    });
  });
});
