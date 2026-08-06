// test/Security/Vuln1_BlacklistBypass.test.js
//
// VULNERABILITY: PropertyToken.transfer / transferFrom only check `to` for
// blacklist/KYC — the sender (msg.sender in transfer, `from` in transferFrom)
// is never validated.  A blacklisted holder can move tokens freely.
//
// Affected lines:
//   PropertyToken.sol:178  transfer — modifiers: whenNotBlackListed(to), whenKYCApproved(to)
//   PropertyToken.sol:201  transferFrom — same modifiers on `to` only
//
// Fix: add whenNotBlackListed(msg.sender) to transfer and
//      whenNotBlackListed(from) / whenKYCApproved(from) to transferFrom.

const { expect } = require("chai");
const { ethers } = require("hardhat");
const {
  deploySystem, kycApprove, createProperty, approveProperty,
  fundAndBuy, completeRaise, getPropertyToken,
} = require("../Suite/helpers");

describe("Vuln1 — Blacklist bypass in PropertyToken transfer", function () {
  let ctx, pt;

  beforeEach(async function () {
    ctx = await deploySystem();
    await kycApprove(ctx, ctx.propOwner);
    await createProperty(ctx);
    await approveProperty(ctx, 0);
    // Both investors buy tokens and get KYC so they can receive PropertyTokens
    await fundAndBuy(ctx, ctx.investor1, 0, 5);
    await fundAndBuy(ctx, ctx.investor2, 0, 5);
    await completeRaise(ctx, 0);
    pt = await getPropertyToken(ctx, 0);
    // Deliver tokens to both investors
    await ctx.tokenFactory.getInvestmentTokens(ctx.investor1.address, 0);
    await ctx.tokenFactory.getInvestmentTokens(ctx.investor2.address, 0);
  });

  // ─── Part A: direct transfer() ────────────────────────────────────────────

  describe("transfer() — sender blacklist not enforced", function () {
    it("BUG: blacklisted holder can call transfer() and tokens move", async function () {
      // Precondition: investor1 holds tokens
      const balBefore = await pt.balanceOf(ctx.investor1.address);
      expect(balBefore).to.equal(ethers.parseEther("5"));

      // Blacklist investor1 — intended to freeze their assets
      await ctx.hestyAC
        .connect(ctx.blacklistManager)
        .blacklistUser(ctx.investor1.address);

      // Expected behaviour: transfer() should REVERT for a blacklisted sender.
      // Actual behaviour:   it SUCCEEDS because only `to` is checked.
      const transferAmt = ethers.parseEther("1");
      await expect(
        pt.connect(ctx.investor1).transfer(ctx.investor2.address, transferAmt)
      ).to.not.be.reverted; // <-- BUG: should revert with "Blacklisted"

      // Confirm tokens actually moved — the blacklist did nothing for the sender
      const balAfter = await pt.balanceOf(ctx.investor1.address);
      expect(balAfter).to.equal(balBefore - transferAmt);
    });

    it("CONTRAST: transfer() correctly blocks a blacklisted RECIPIENT", async function () {
      // This shows the check IS working for `to`, just not for `from`
      await ctx.hestyAC
        .connect(ctx.blacklistManager)
        .blacklistUser(ctx.investor2.address);

      await expect(
        pt
          .connect(ctx.investor1)
          .transfer(ctx.investor2.address, ethers.parseEther("1"))
      ).to.be.revertedWith("Blacklisted");
    });
  });

  // ─── Part B: transferFrom() ────────────────────────────────────────────────

  describe("transferFrom() — from-address blacklist not enforced", function () {
    it("BUG: approved spender can drain a blacklisted holder via transferFrom()", async function () {
      // investor1 pre-approves owner as spender
      await pt
        .connect(ctx.investor1)
        .approve(ctx.owner.address, ethers.MaxUint256);

      // investor1 is now blacklisted
      await ctx.hestyAC
        .connect(ctx.blacklistManager)
        .blacklistUser(ctx.investor1.address);

      const balBefore = await pt.balanceOf(ctx.investor1.address);

      // Expected: transferFrom should REVERT because `from` is blacklisted.
      // Actual:   it SUCCEEDS — `from` is never checked.
      const transferAmt = ethers.parseEther("1");
      await expect(
        pt
          .connect(ctx.owner)
          .transferFrom(ctx.investor1.address, ctx.investor2.address, transferAmt)
      ).to.not.be.reverted; // <-- BUG: should revert with "Blacklisted"

      // Tokens moved out of the "frozen" account
      expect(await pt.balanceOf(ctx.investor1.address)).to.equal(
        balBefore - transferAmt
      );
    });

    it("BUG: a non-KYC holder's tokens can be transferred out via transferFrom()", async function () {
      // investor1 pre-approves owner
      await pt
        .connect(ctx.investor1)
        .approve(ctx.owner.address, ethers.MaxUint256);

      // Revoke investor1's KYC (simulate regulatory de-registration)
      await ctx.hestyAC.connect(ctx.kycManager).revertUserKYC(ctx.investor1.address);

      const transferAmt = ethers.parseEther("1");

      // Expected: REVERT because `from` lost KYC.
      // Actual:   SUCCEEDS — transferFrom only checks KYC on `to`.
      await expect(
        pt
          .connect(ctx.owner)
          .transferFrom(ctx.investor1.address, ctx.investor2.address, transferAmt)
      ).to.not.be.reverted; // <-- BUG: should revert with "No KYC Made"

      expect(await pt.balanceOf(ctx.investor2.address)).to.be.gt(
        ethers.parseEther("5")
      );
    });
  });
});
